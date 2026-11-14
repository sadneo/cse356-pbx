import { expect, test } from "vitest";
import { type CallContext, counted, dialplanXml } from "../src/xml.ts";

const businessId = "11111111-1111-4111-8111-111111111111";
const menuId = "22222222-2222-4222-8222-222222222222";
const base: CallContext = {
  businessId,
  context: `business_${businessId}`,
  did: null,
  destination: "101",
  reason: null,
  forwarded: false,
  digit: "",
  tries: 0,
  hops: 0,
  recording: false,
  caller: "102",
  now: new Date("2026-11-13T12:00:00Z"),
  media: (kind, id) => `http://telephony/${kind}/${id}.wav`,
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
    greetingAssetId: null as string | null,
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

test("a diversion without a target goes to the extension's voicemail", () => {
  const xml = dialplanXml({ ...base, context: "public", reason: "busy" }, { extension });
  expect(actions(xml)).toContain(`transfer vm_101 XML business_${businessId}`);
});

test("already forwarded calls end in voicemail instead of forwarding again", () => {
  const xml = dialplanXml({ ...base, reason: "noanswer", forwarded: true }, { extension });
  expect(actions(xml)).toContain(`transfer vm_101 XML business_${businessId}`);
});

test("voicemail box destinations transfer to the box", () => {
  const nested = { ...menu, config: { ...menu.config, entries: { "1": "vm:101" } } };
  const result = { ...base, destination: `ivr_${menuId}_result`, digit: "1" };
  expect(actions(dialplanXml(result, { feature: nested })).at(-1)).toBe(
    `transfer vm_101 XML business_${businessId}`,
  );
});

test("leaving a message plays the greeting and records into the upload spool", () => {
  const mailbox = { id: menuId, number: "101", greeting: true };
  const deposit = actions(
    dialplanXml({ ...base, destination: "vm_101", caller: "%2B1%20555" }, { mailbox }),
  );
  expect(deposit).toContain(`playback http://telephony/mailbox/${menuId}.wav`);
  const record = deposit.find((a) => a.startsWith("record "));
  expect(record).toMatch(
    new RegExp(
      `^record /var/spool/pbx/voicemail-messages/businessId=${businessId}&amp;mailboxId=${menuId}&amp;producerMessageId=\\$\\{uuid\\}&amp;caller=%2B1%20555&amp;receivedAt=2026-11-13T12:00:00.000Z\\.wav 180 `,
    ),
  );
  // Without an uploaded greeting the caller hears the stock prompt with the extension number.
  const stock = actions(
    dialplanXml({ ...base, destination: "vm_101" }, { mailbox: { ...mailbox, greeting: false } }),
  );
  expect(stock).toContain(
    "playback file_string://voicemail/vm-person.wav!digits/1.wav!digits/0.wav!digits/1.wav!voicemail/vm-not_available.wav",
  );
});

test("the voicemail check hands the caller's mailbox to the httapi conversation", () => {
  const xml = dialplanXml(
    { ...base, context: "public", destination: "*98" },
    {
      voicemail: { mailboxId: menuId, httapiUrl: "http://telephony/internal/freeswitch/voicemail" },
    },
  );
  expect(xml).toContain('expression="^\\*98$"');
  expect(actions(xml)).toContain(
    `httapi {url=http://telephony/internal/freeswitch/voicemail,pbx_business_id=${businessId},pbx_mailbox_id=${menuId}}`,
  );
});

test("first steps export accounting variables and record only for recording businesses", () => {
  const first = { ...base, context: "public", reason: "record" as const };
  const plain = actions(dialplanXml({ ...first, recording: false }, { extension }));
  expect(plain).toContain("export pbx_session_id=${uuid}");
  expect(plain).toContain(`export pbx_business_id=${businessId}`);
  const starts = (list: string[]) => list.find((a) => a.includes("record_session"));
  expect(starts(plain)).toBeUndefined();
  const recorded = actions(dialplanXml({ ...first, recording: true }, { extension }));
  expect(starts(recorded)).toContain(
    `set execute_on_answer=record_session /var/spool/pbx/recordings/businessId=${businessId}&amp;sessionId=\${pbx_session_id}`,
  );
  // Spool names must fit a Linux file name once FreeSWITCH expands each variable to a UUID.
  const name = starts(recorded)!.split("/").at(-1)!.replaceAll("&amp;", "&");
  expect(name.replace(/\$\{\w+\}/g, menuId).length).toBeLessThan(255);
  // Later steps on the same channel neither reset the session nor start a second recording.
  const later = actions(dialplanXml({ ...base, recording: true }, { extension }));
  expect(later.some((a) => a.includes("record_session") || a.startsWith("export"))).toBe(false);
});

test("recorded calls bridge in FreeSWITCH and divert on the bridge outcome", () => {
  const xml = actions(dialplanXml({ ...base, context: "public", reason: "record" }, { extension }));
  expect(xml.find((a) => a.startsWith("bridge"))).toContain("sip_h_X-PBX-Forwarded=1");
  expect(xml.slice(-2)).toEqual([
    "set pbx_divert=${originate_disposition}",
    `transfer 101 XML business_${businessId}`,
  ]);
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

test("IVR menus play their uploaded greeting, or a tone without one", () => {
  const greeted = { ...menu, config: { ...menu.config, greetingAssetId: menuId } };
  const play = (feature: typeof menu) =>
    actions(dialplanXml({ ...base, destination: "400" }, { feature })).find((a) =>
      a.startsWith("play_and_get_digits"),
    );
  expect(play(greeted)).toContain(` http://telephony/asset/${menuId}.wav `);
  expect(play(menu)).toContain(" tone_stream://");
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

test("counts play as callie's number prompts", () => {
  const names = (count: number) => counted(count).map((file) => file.slice(7, -4));
  expect(names(7)).toEqual(["7"]);
  expect(names(34)).toEqual(["30", "4"]);
  expect(names(40)).toEqual(["40"]);
  expect(names(100)).toEqual(["1", "hundred"]);
});

test("incoming DID calls are accounted as incoming and transfer to the number's route", () => {
  const did = "+16315550100";
  const xml = dialplanXml(
    { ...base, context: "public", did, destination: did },
    { routed: menuId },
  );
  expect(xml).toContain('expression="^\\+16315550100$"');
  expect(xml).toContain('data="pbx_direction=incoming"');
  expect(xml).toContain(`data="pbx_did=${did}"`);
  expect(xml).toContain(`data="feature_${menuId} XML business_${businessId}"`);
});

test("forwarding, IVR digits, ring-group no-answer, and number routes transfer to outside numbers", () => {
  const outside = "+16315550199";
  const step = `transfer ${outside} XML business_${businessId}`;
  const forwarded = { ...extension, forwardAlways: outside };
  expect(
    actions(
      dialplanXml({ ...base, context: "public", reason: "always" }, { extension: forwarded }),
    ),
  ).toContain(step);
  const result = { ...base, destination: `ivr_${menuId}_result`, digit: "1" };
  const dialed = { ...menu, config: { ...menu.config, entries: { "1": outside } } };
  expect(actions(dialplanXml(result, { feature: dialed })).at(-1)).toBe(step);
  const group = {
    id: menuId,
    config: {
      kind: "ring_group" as const,
      strategy: "simultaneous" as const,
      members: [{ number: "101", seconds: 10 }],
      noAnswerDestination: outside,
    },
  };
  expect(actions(dialplanXml({ ...base, destination: "200" }, { feature: group })).at(-1)).toBe(
    step,
  );
  expect(actions(dialplanXml(base, { routed: outside }))).toContain(step);
});

test("each outside leg gets its own financial check; unauthorized businesses are blocked", () => {
  const call = { ...base, destination: "+16315550199" };
  const leg = (status: "active" | "past_due" | undefined) =>
    actions(
      dialplanXml(call, {
        external: {
          number: call.destination,
          policy: status && { status, pastDueAt: null, international: false },
        },
      }),
    );
  for (const blocked of [leg("past_due"), leg(undefined)])
    expect(blocked.slice(-2)).toEqual(["set pbx_outcome=blocked", "hangup CALL_REJECTED"]);
  expect(leg("active")).not.toContain("set pbx_outcome=blocked");
  expect(
    dialplanXml(call, { external: { number: call.destination, policy: undefined } }),
  ).toContain('expression="^\\+16315550199$"');
});
