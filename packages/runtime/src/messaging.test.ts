import { createServer, type Socket } from "node:net";
import { expect, expectTypeOf, test, vi } from "vitest";
import type { EventPayloads } from "@pbx/contracts";
import { broker, type consume } from "./messaging.ts";

test("the queue determines the consumer payload type", () => {
  expectTypeOf<Parameters<Parameters<typeof consume<"billing.legs">>[4]>[1]>().toEqualTypeOf<
    EventPayloads["call.leg.ended"]
  >();
});

test("broker startup rejects a TCP peer that never completes the AMQP handshake", async () => {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.resume();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing broker test port");
  vi.stubEnv("AMQP_URL", `amqp://127.0.0.1:${address.port}`);
  try {
    await expect(broker()).rejects.toThrow("connect ETIMEDOUT");
  } finally {
    vi.unstubAllEnvs();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}, 8000);
