import { getServerEnv } from "./env";
import { isAuthorizedInternalRequest } from "./internal-auth";

/**
 * Guard for `/api/internal/*` routes. Returns a 401 response when the shared FreeSWITCH
 * credentials are missing or wrong, otherwise null so the caller continues.
 */
export function rejectUnauthorizedInternal(request: Request): Response | null {
  const env = getServerEnv();
  const allowed = isAuthorizedInternalRequest(request.headers.get("authorization"), {
    user: env.FREESWITCH_XML_CURL_USER,
    secret: env.FREESWITCH_XML_CURL_SECRET,
  });
  if (allowed) return null;
  return new Response("Unauthorized", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="pbx-demo internal"', "Cache-Control": "no-store" },
  });
}

/** XML answer for mod_xml_curl. */
export function xmlResponse(xml: string): Response {
  return new Response(xml, {
    status: 200,
    headers: { "Content-Type": "text/xml; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/**
 * Reads a multipart body from FreeSWITCH upload scripts. An empty or non-form POST must be 400,
 * not 500: FreeSWITCH would otherwise retry a request that can never succeed.
 */
export async function readMultipartForm(request: Request): Promise<FormData | Response> {
  try {
    return await request.formData();
  } catch {
    return jsonResponse({ error: "Expected a multipart form upload." }, 400);
  }
}
