import { createServer, type Socket } from "node:net";
import { expect, test, vi } from "vitest";
import { broker } from "./messaging.ts";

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
