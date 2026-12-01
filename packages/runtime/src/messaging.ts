import amqp, { type ConfirmChannel, type ChannelModel, type ConsumeMessage } from "amqplib";
import { randomUUID } from "node:crypto";
import { lt, sql as expression } from "drizzle-orm";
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
  bindings,
  eventSchema,
  routingKey,
  subscriptions,
  type Event,
  type EventPayloads,
  type EventType,
} from "@pbx/contracts";
import type { Database, Sql, Transaction } from "./database.ts";
import { requiredEnv } from "./http.ts";
import { logger } from "./log.ts";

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
  connection.on("error", (error: unknown) =>
    logger.error({ err: error }, "broker_connection_failed"),
  );
  connection.on("close", () => process.exit(1));
  const channel = await connection.createConfirmChannel();
  channel.on("error", (error: unknown) => {
    logger.error({ err: error }, "broker_channel_failed");
    process.exit(1);
  });
  await channel.assertExchange(exchange, "topic", { durable: true });
  for (const [queue, type] of Object.entries(subscriptions)) {
    await channel.assertQueue(queue, { durable: true, arguments: { "x-queue-type": "quorum" } });
    await channel.bindQueue(queue, exchange, bindings[queue as keyof typeof subscriptions] ?? type);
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

// Published outbox rows serve only debugging and tests, which read recent events. Consumers dedupe
// redeliveries by event id within the inbox retention, and by their own natural keys after that.
// A redelivery follows its original within minutes: RabbitMQ requeues unacknowledged messages when
// a consumer disconnects, and a publisher resends its unconfirmed batch when it restarts.
const outboxRetention = "10 minutes";
const inboxRetention = "1 day";
const pruneInterval = 60 * 1000;
// A publisher sends this many outbox rows per transaction and waits for their confirms together.
const publishBatch = 100;

/** `keepPublished` keeps published rows for a module that reads its own event history. */
export function startOutbox(
  sql: Sql,
  schema: string,
  channel: ConfirmChannel,
  { keepPublished = false } = {},
) {
  let stopped = false;
  if (!keepPublished) {
    const prune = () =>
      sql`DELETE FROM ${sql(`${schema}.outbox`)} WHERE published AND occurred_at < now() - ${outboxRetention}::interval`.catch(
        (error: unknown) => logger.error({ err: error, schema }, "outbox_prune_failed"),
      );
    void prune();
    setInterval(() => void prune(), pruneInterval).unref();
  }
  const loop = async () => {
    while (!stopped) {
      let found = 0;
      try {
        await sql.begin(async (tx) => {
          const rows =
            await tx`SELECT * FROM ${tx(`${schema}.outbox`)} WHERE NOT published ORDER BY occurred_at, id LIMIT ${publishBatch} FOR UPDATE SKIP LOCKED`;
          found = rows.length;
          if (!found) return;
          // Messages go out in row order; their confirms are awaited together.
          await Promise.all(
            rows.map((row) =>
              publish(channel, routingKey(row.type, row.payload), {
                id: row.id,
                type: row.type,
                contractVersion: 1,
                aggregateId: row.aggregate_id,
                aggregateVersion: row.aggregate_version,
                occurredAt: new Date(row.occurred_at).toISOString(),
                payload: row.payload,
              }),
            ),
          );
          await tx`UPDATE ${tx(`${schema}.outbox`)} SET published = true WHERE id IN ${tx(rows.map((row) => row.id as string))}`;
        });
      } catch (error) {
        logger.error({ err: error }, "outbox_publish_failed");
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

const prunedInboxes = new WeakSet<object>();

function pruneInbox(db: Database, inbox: ReturnType<typeof messagingTables>["inbox"]) {
  if (prunedInboxes.has(inbox)) return;
  prunedInboxes.add(inbox);
  const prune = () =>
    db
      .delete(inbox)
      .where(lt(inbox.receivedAt, expression`now() - ${inboxRetention}::interval`))
      .catch((error: unknown) => logger.error({ err: error }, "inbox_prune_failed"));
  void prune();
  setInterval(() => void prune(), pruneInterval).unref();
}

const uniqueViolationAttempts = 3;

/**
 * Replicas consume a queue concurrently, so two snapshots of a new aggregate can insert the same
 * row at once. ON CONFLICT resolves that only on its target index; every other unique index on the
 * table raises a unique violation instead. That error arrives after the other transaction commits,
 * so running the transaction again takes the ON CONFLICT path.
 */
export async function retryUniqueViolations<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const code =
        (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
      if (code !== "23505" || attempt >= uniqueViolationAttempts) throw error;
      logger.warn({ err: error, attempt }, "event_unique_violation_retried");
    }
  }
}

export async function consume<Q extends keyof typeof subscriptions>(
  db: Database,
  inbox: ReturnType<typeof messagingTables>["inbox"],
  connection: ChannelModel,
  queue: Q,
  // A returned function runs after the transaction commits and before the ack. Its errors are
  // logged and swallowed: the event is already stored, so it must not cause redelivery.
  handle: (
    transaction: Transaction,
    payload: EventPayloads[(typeof subscriptions)[Q]],
  ) => Promise<void | (() => Promise<void>)>,
) {
  pruneInbox(db, inbox);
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
        logger.error({ err: error }, "invalid_event");
        await publish(
          channel,
          `${queue}.failed`,
          { body: message.content.toString(), reason: "Invalid event envelope" },
          "",
        );
        channel.ack(message);
        return;
      }
      const afterCommit = await retryUniqueViolations(() =>
        db.transaction(async (tx) => {
          const inserted = await tx
            .insert(inbox)
            .values({ id: value.id })
            .onConflictDoNothing()
            .returning({ id: inbox.id });
          return inserted.length
            ? await handle(tx, value.payload as EventPayloads[(typeof subscriptions)[Q]])
            : undefined;
        }),
      );
      if (typeof afterCommit === "function") {
        try {
          await afterCommit();
        } catch (error) {
          logger.error({ err: error, queue }, "event_follow_up_failed");
        }
      }
      channel.ack(message);
    } catch (error) {
      // Leave unacknowledged messages for redelivery after Kubernetes restarts us.
      logger.error({ err: error }, "event_consumer_failed");
      process.exit(1);
    }
  });
}

// A batch closes at this size or this long after its first message, whichever comes first.
const consumeBatchSize = 100;
const consumeBatchWait = 50;

/**
 * Handles up to `consumeBatchSize` events in one transaction, for a queue whose handler ignores
 * repeated events by its own keys: a failed batch is redelivered whole. A returned function runs
 * after the batch is acknowledged; its errors are logged and swallowed.
 */
export async function consumeBatch<Q extends keyof typeof subscriptions>(
  db: Database,
  connection: ChannelModel,
  queue: Q,
  handle: (
    transaction: Transaction,
    payloads: EventPayloads[(typeof subscriptions)[Q]][],
  ) => Promise<void | (() => Promise<void>)>,
) {
  const channel = await connection.createConfirmChannel();
  channel.on("error", () => process.exit(1));
  // Room for a second batch to arrive while the first commits.
  await channel.prefetch(consumeBatchSize * 2);
  let pending: ConsumeMessage[] = [];
  let timer: NodeJS.Timeout | undefined;
  let done = Promise.resolve();
  const run = async (messages: ConsumeMessage[]) => {
    const payloads: EventPayloads[(typeof subscriptions)[Q]][] = [];
    for (const message of messages) {
      try {
        const value = eventSchema.parse(JSON.parse(message.content.toString()));
        if (value.type !== subscriptions[queue]) throw new Error();
        payloads.push(value.payload as EventPayloads[(typeof subscriptions)[Q]]);
      } catch (error) {
        logger.error({ err: error }, "invalid_event");
        await publish(
          channel,
          `${queue}.failed`,
          { body: message.content.toString(), reason: "Invalid event envelope" },
          "",
        );
      }
    }
    const afterAck = payloads.length
      ? await db.transaction((tx) => handle(tx, payloads))
      : undefined;
    for (const message of messages) channel.ack(message);
    if (typeof afterAck === "function") {
      try {
        await afterAck();
      } catch (error) {
        logger.error({ err: error, queue }, "event_follow_up_failed");
      }
    }
  };
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    const messages = pending;
    pending = [];
    if (messages.length)
      done = done
        .then(() => run(messages))
        .catch((error: unknown) => {
          // Leave unacknowledged messages for redelivery after Kubernetes restarts us.
          logger.error({ err: error, queue }, "event_consumer_failed");
          process.exit(1);
        });
  };
  await channel.consume(queue, (message) => {
    if (!message) return;
    pending.push(message);
    if (pending.length >= consumeBatchSize) flush();
    else timer ??= setTimeout(flush, consumeBatchWait);
  });
}
