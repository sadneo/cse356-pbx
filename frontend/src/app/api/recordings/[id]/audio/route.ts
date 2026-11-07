import { and, callRecordings, eq, getDatabase } from "@pbx/db";
import { apiError, authenticateApiRequest } from "@/lib/api-auth";
import { getObject } from "@/lib/storage";
import { uuidSchema } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Streams a call recording to the dashboard player. Only the owning business may listen. */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const auth = await authenticateApiRequest(request);
  if (auth instanceof Response) return auth;

  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) return apiError("Not found", 404);

  const [row] = await getDatabase()
    .select({ objectKey: callRecordings.objectKey })
    .from(callRecordings)
    .where(and(eq(callRecordings.id, id), eq(callRecordings.tenantId, auth.tenant.id)))
    .limit(1);
  if (!row) return apiError("Not found", 404);

  const object = await getObject(row.objectKey);
  if (!object) return apiError("Not found", 404);

  return new Response(object.body, {
    headers: {
      "Content-Type": "audio/wav",
      ...(object.contentLength === undefined
        ? {}
        : { "Content-Length": String(object.contentLength) }),
      "Cache-Control": "private, no-store",
    },
  });
}
