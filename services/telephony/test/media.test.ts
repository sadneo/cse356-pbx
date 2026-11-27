import { expect, test } from "vitest";
import { mediaUrl, verifyMedia } from "../src/media.ts";

process.env.INTERNAL_TOKEN = "test-token";
const businessId = "eb9ba5ce-15c4-4634-9f1a-3673ff197404";
const id = "582fb594-17b8-4bb1-a4be-256c040b3be9";

// mod_httapi strips the parenthesized options before requesting the URL.
const requested = (url: string) => url.replace(/\/\/\([^)]*\)/, "//");

test("immutable media is cached for a day; mailbox greetings are not", () => {
  const origin = "http://telephony.pbx.svc.cluster.local";
  for (const kind of ["asset", "message"] as const) {
    expect(mediaUrl(origin, businessId, kind, id)).toMatch(
      /^http:\/\/\(cache_control=86400\)telephony\.pbx\.svc\.cluster\.local\/internal\/freeswitch\/media\//,
    );
  }
  expect(mediaUrl(origin, businessId, "mailbox", id)).toMatch(
    /^http:\/\/telephony\.pbx\.svc\.cluster\.local\/internal\/freeswitch\/media\//,
  );
});

test("the signed path still verifies once FreeSWITCH drops the cache option", () => {
  const url = new URL(requested(mediaUrl("http://telephony:3000", businessId, "asset", id)));
  expect(url.host).toBe("telephony:3000");
  const [, , , , signature, business, kind, file] = url.pathname.split("/");
  expect(() => verifyMedia(signature!, business!, kind!, file!)).not.toThrow();
});
