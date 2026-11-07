import { hostname } from "node:os";

export const dynamic = "force-dynamic";

/** Liveness for the k3s probes; deliberately touches no database. */
export function GET() {
  return Response.json(
    { status: "ok", hostname: hostname() },
    { headers: { "Cache-Control": "no-store" } },
  );
}
