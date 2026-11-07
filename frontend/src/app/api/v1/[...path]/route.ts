import { dispatchV1 } from "@/lib/v1/router";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handle(
  method: string,
  request: Request,
  context: { params: Promise<{ path: string[] }> },
) {
  const { path } = await context.params;
  return dispatchV1(method, request, path ?? []);
}

export const GET = (request: Request, context: { params: Promise<{ path: string[] }> }) =>
  handle("GET", request, context);
export const POST = (request: Request, context: { params: Promise<{ path: string[] }> }) =>
  handle("POST", request, context);
export const PATCH = (request: Request, context: { params: Promise<{ path: string[] }> }) =>
  handle("PATCH", request, context);
export const DELETE = (request: Request, context: { params: Promise<{ path: string[] }> }) =>
  handle("DELETE", request, context);
