import amqp, { type ConfirmChannel, type ChannelModel } from "amqplib";
import { randomUUID } from "node:crypto";
import { ZodError } from "zod";
import { sql as expression } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  type pgSchema,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import {
  eventSchema,
  subscriptions,
  type Event,
  type EventPayloads,
  type EventType,
} from "@pbx/contracts";
import type { Sql, Transaction } from "./database.ts";
import { requiredEnv } from "./http.ts";

export function messagingTables(schema: ReturnType<typeof pgSchema>) {
  return {
    outbox: schema.table(
      "outbox",
      {
        id: uuid("id").primaryKey(),
        type: text("type").notNull(),
        aggregateId: uuid("aggregate_id").notNull(),
        aggregateVersion: integer("aggregate_version").notNull(),
        payload: jsonb("payload").notNull(),
        occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
        published: boolean("published").notNull().default(false),
      },
      (table) => [
        index("outbox_pending_idx")
          .on(table.occurredAt, table.id)
          .where(expression`not ${table.published}`),
      ],
    ),
    inbox: schema.table("inbox", {
      id: uuid("id").primaryKey(),
      receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    }),
  };
}

export function event<K extends EventType>(
  type: K,
  aggregateId: string,
  aggregateVersion: number,
  payload: EventPayloads[K],
) {
  return { id: randomUUID(), type, aggregateId, aggregateVersion, payload };
}

const exchange = "pbx.events";

export async function broker() {
  const connection = await amqp.connect(
    process.env.AMQP_URL ?? {
      hostname: requiredEnv("AMQP_HOST"),
      username: requiredEnv("AMQP_USERNAME"),
      password: requiredEnv("AMQP_PASSWORD"),
    },
    { timeout: 5000 },
  );
  connection.on("error", () => console.error("broker_connection_failed"));
  connection.on("close", () => process.exit(1));
  const channel = await connection.createConfirmChannel();
  channel.on("error", () => {
    console.error("broker_channel_failed");
    process.exit(1);
  });
  await channel.assertExchange(exchange, "topic", { durable: true });
  for (const [queue, routingKey] of Object.entries(subscriptions)) {
    await channel.assertQueue(queue, { durable: true, arguments: { "x-queue-type": "quorum" } });
    await channel.bindQueue(queue, exchange, routingKey);
    await channel.assertQueue(`${queue}.failed`, {
      durable: true,
      arguments: { "x-queue-type": "quorum" },
    });
  }
  return { connection, channel };
}

async function publish(
  channel: ConfirmChannel,
  routingKey: string,
  payload: unknown,
  targetExchange = exchange,
) {
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Publisher confirm timed out")), 5000);
    channel.publish(
      targetExchange,
      routingKey,
      Buffer.from(JSON.stringify(payload)),
      {
        persistent: true,
        contentType: "application/json",
      },
      (error) => {
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      },
    );
  });
}

export function startOutbox(sql: Sql, schema: string, channel: ConfirmChannel) {
  let stopped = false;
  const loop = async () => {
    while (!stopped) {
      let found = false;
      try {
        await sql.begin(async (tx) => {
          const [row] =
            await tx`SELECT * FROM ${tx(`${schema}.outbox`)} WHERE NOT published ORDER BY occurred_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`;
          if (!row) return;
          found = true;
          await publish(channel, row.type, {
            id: row.id,
            type: row.type,
            contractVersion: 1,
            aggregateId: row.aggregate_id,
            aggregateVersion: row.aggregate_version,
            occurredAt: new Date(row.occurred_at).toISOString(),
            payload: row.payload,
          });
          await tx`UPDATE ${tx(`${schema}.outbox`)} SET published = true WHERE id = ${row.id}`;
        });
      } catch (error) {
        console.error("outbox_publish_failed", {
          name: error instanceof Error ? error.name : "unknown",
          code: (error as { code?: string }).code,
        });
        process.exit(1);
      }
      if (!found) await new Promise((resolve) => setTimeout(resolve, 200));
    }
  };
  void loop();
  return () => {
    stopped = true;
  };
}

export async function consume<Q extends keyof typeof subscriptions>(
  sql: Sql,
  schema: string,
  connection: ChannelModel,
  queue: Q,
  // A returned function runs after the transaction commits and before the ack. Its errors are
  // logged and swallowed: the event is already stored, so it must not cause redelivery.
  handle: (
    transaction: Transaction,
    payload: EventPayloads[(typeof subscriptions)[Q]],
  ) => Promise<void | (() => Promise<void>)>,
) {
  const channel = await connection.createConfirmChannel();
  channel.on("error", () => process.exit(1));
  await channel.prefetch(1);
  await channel.consume(queue, async (message) => {
    if (!message) return;
    try {
      let value: Event;
      try {
        value = eventSchema.parse(JSON.parse(message.content.toString()));
        if (value.type !== subscriptions[queue]) throw new Error();
      } catch (error) {
        console.error(
          "invalid_event",
          error instanceof ZodError
            ? error.issues.map(({ path, code }) => ({ path, code }))
            : { name: error instanceof Error ? error.name : "unknown" },
        );
        await publish(
          channel,
          `${queue}.failed`,
          { body: message.content.toString(), reason: "Invalid event envelope" },
          "",
        );
        channel.ack(message);
        return;
      }
      const afterCommit = await sql.begin(async (tx) => {
        const inserted =
          await tx`INSERT INTO ${tx(`${schema}.inbox`)} (id) VALUES (${value.id}) ON CONFLICT DO NOTHING RETURNING id`;
        return inserted.length
          ? await handle(tx, value.payload as EventPayloads[(typeof subscriptions)[Q]])
          : undefined;
      });
      if (typeof afterCommit === "function") {
        try {
          await afterCommit();
        } catch (error) {
          console.error("event_follow_up_failed", {
            queue,
            name: error instanceof Error ? error.name : "unknown",
            code: (error as { code?: string }).code,
          });
        }
      }
      channel.ack(message);
    } catch (error) {
      // Leave unacknowledged messages for redelivery after Kubernetes restarts us.
      console.error("event_consumer_failed", {
        name: error instanceof Error ? error.name : "unknown",
        code: (error as { code?: string }).code,
      });
      process.exit(1);
    }
  });
}
