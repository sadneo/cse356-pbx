import { expect, test } from "vitest";
import { type CallContext, dialplanXml } from "../src/xml.ts";

const businessId = "11111111-1111-4111-8111-111111111111";
const menuId = "22222222-2222-4222-8222-222222222222";
const base: CallContext = {
  businessId,
  context: `business_${businessId}`,
  destination: "101",
  reason: null,
  forwarded: false,
  digit: "",
  tries: 0,
  hops: 0,
};
const extension = {
  number: "101",
  forwardAlways: "102",
  forwardBusy: null,
  forwardNoAnswer: "300",
};
const menu = {
  id: menuId,
  config: {
    kind: "ivr_menu" as const,
    entries: { "1": "101", "#": "102" },
    timeoutSeconds: 5,
    repeats: 1,
    timeoutDestination: "300",
    invalidDestination: null,
  },
};
const actions = (xml: string) =>
  [...xml.matchAll(/application="([^"]+)"(?: data="([^"]*)")?/g)].map(([, app = "", data]) =>
    data === undefined ? app : `${app} ${data}`,
  );

test("unknown targets fail closed", () => {
  expect(dialplanXml(base, undefined)).toContain('status="not found"');
});

test("a diverted extension transfers to its forward target and marks the call forwarded", () => {
  const xml = dialplanXml({ ...base, context: "public", reason: "always" }, { extension });
  expect(xml).toContain('<context name="public">');
  expect(actions(xml)).toContain("set pbx_forwarded=true");
  expect(actions(xml)).toContain(`transfer 102 XML business_${businessId}`);
});

test("a diversion without a target hangs up with the matching cause", () => {
  const xml = dialplanXml({ ...base, context: "public", reason: "busy" }, { extension });
  expect(actions(xml)).toContain("hangup USER_BUSY");
});

test("already forwarded calls never forward again", () => {
  const xml = dialplanXml({ ...base, reason: "noanswer", forwarded: true }, { extension });
  expect(actions(xml)).toContain("hangup NO_ANSWER");
});

test("extension legs go back through Kamailio with trusted business context", () => {
  const xml = dialplanXml({ ...base, forwarded: true }, { extension });
  expect(actions(xml)).toContain(
    `bridge {sip_h_X-PBX-Business=${businessId},sip_h_X-PBX-Forwarded=1}sofia/internal/101@127.0.0.1:5060`,
  );
});

test("ring groups ring members in parallel or in order, then take the no-answer action", () => {
  const members = [
    { number: "101", seconds: 10 },
    { number: "102", seconds: 15 },
  ];
  const group = (strategy: "simultaneous" | "sequential") => ({
    feature: {
      id: menuId,
      config: { kind: "ring_group" as const, strategy, members, noAnswerDestination: "300" },
    },
  });
  const simultaneous = actions(dialplanXml({ ...base, destination: "200" }, group("simultaneous")));
  expect(simultaneous.find((a) => a.startsWith("bridge"))).toMatch(
    /\[leg_timeout=10\]sofia\/internal\/101@127\.0\.0\.1:5060,\[leg_timeout=15\]sofia\/internal\/102@/,
  );
  expect(simultaneous.at(-1)).toBe(`transfer 300 XML business_${businessId}`);
  const sequential = actions(dialplanXml({ ...base, destination: "200" }, group("sequential")));
  expect(sequential.find((a) => a.startsWith("bridge"))).toContain(
    "101@127.0.0.1:5060|[leg_timeout=15]",
  );
});

test("IVR menus collect one digit and route it", () => {
  const entry = actions(dialplanXml({ ...base, destination: "400" }, { feature: menu }));
  expect(entry).toContain("set pbx_ivr_tries=0");
  expect(entry.find((a) => a.startsWith("play_and_get_digits"))).toMatch(
    /^play_and_get_digits 1 1 1 5000 /,
  );
  expect(entry.at(-1)).toBe(`transfer ivr_${menuId}_result XML business_${businessId}`);

  const result = { ...base, destination: `ivr_${menuId}_result` };
  expect(actions(dialplanXml({ ...result, digit: "#" }, { feature: menu })).at(-1)).toBe(
    `transfer 102 XML business_${businessId}`,
  );
  // Timeout with repeats left replays the menu without resetting the count.
  expect(actions(dialplanXml(result, { feature: menu })).slice(-2)).toEqual([
    "set pbx_ivr_tries=1",
    `transfer ivr_${menuId} XML business_${businessId}`,
  ]);
  const replay = actions(
    dialplanXml({ ...base, destination: `ivr_${menuId}`, tries: 1 }, { feature: menu }),
  );
  expect(replay).not.toContain("set pbx_ivr_tries=0");
  // Feature ids route to `feature_<id>`, which reaches numberless submenus.
  const nested = { ...menu, config: { ...menu.config, entries: { "2": menuId } } };
  expect(actions(dialplanXml({ ...result, digit: "2" }, { feature: nested })).at(-1)).toBe(
    `transfer feature_${menuId} XML business_${businessId}`,
  );
  // Out of repeats: timeout and invalid digits take their own actions.
  expect(actions(dialplanXml({ ...result, tries: 1 }, { feature: menu })).at(-1)).toBe(
    `transfer 300 XML business_${businessId}`,
  );
  expect(actions(dialplanXml({ ...result, tries: 1, digit: "9" }, { feature: menu })).at(-1)).toBe(
    "hangup NORMAL_CLEARING",
  );
});

test("transfer chains stop after the hop limit", () => {
  expect(actions(dialplanXml({ ...base, hops: 20 }, { extension }))).toContain(
    "hangup EXCHANGE_ROUTING_ERROR",
  );
});
