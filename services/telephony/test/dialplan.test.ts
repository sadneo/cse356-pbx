import { expect, test } from "vitest";
import { type CallContext, counted, dialplanXml, isOpen, ringing } from "../src/xml.ts";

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
  timezone: "America/New_York",
  caller: "102",
  callerE164: null,
  extension: null,
  now: new Date("2026-11-13T12:00:00Z"),
  media: (kind, id) => `http://telephony/${kind}/${id}.wav`,
};
const extensionId = "33333333-3333-4333-8333-333333333333";
const extension = {
  id: extensionId,
  number: "101",
  forwardAlways: "102",
  forwardBusy: null,
  forwardNoAnswer: "300",
  simultaneousNumbers: [] as string[],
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

test("extension and voicemail routes record their extension before connecting", () => {
  const record = `set pbx_target_extension_ids=\${pbx_target_extension_ids}:${extensionId}`;
  const dialed = actions(dialplanXml({ ...base, reason: "bridge" }, { extension }));
  const bridge = dialed.findIndex((step) => step.startsWith("bridge "));
  expect(dialed.slice(0, bridge)).toContain(record);
  const mailbox = actions(
    dialplanXml(
      { ...base, destination: "vm_101" },
      { mailbox: { id: extensionId, number: "101", greeting: false } },
    ),
  );
  expect(mailbox.slice(0, mailbox.indexOf("answer"))).toContain(record);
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

test.each(["101", "*98"])(
  "internal calls to %s retain the calling extension in accounting",
  (destination) => {
    const xml = actions(
      dialplanXml(
        { ...base, context: "public", destination, extension: { id: menuId, number: "102" } },
        destination === "*98"
          ? { voicemail: { mailboxId: menuId, httapiUrl: "http://telephony/voicemail" } }
          : { extension },
      ),
    );
    expect(xml).toContain("export pbx_direction=internal");
    expect(xml).toContain("export pbx_caller=102");
    expect(xml).toContain(`export pbx_extension_id=${menuId}`);
  },
);

test("an external caller is recorded in E.164 when it can be normalized", () => {
  const incoming = { ...base, context: "public", did: "+16315550100" };
  expect(
    actions(dialplanXml({ ...incoming, callerE164: "+16315553325" }, { extension })),
  ).toContain("export pbx_caller=+16315553325");
  expect(actions(dialplanXml(incoming, { extension }))).toContain(
    "export pbx_caller=${caller_id_number}",
  );
});

test("first steps export accounting variables and record only for recording businesses", () => {
  const first = { ...base, context: "public", reason: "bridge" as const };
  const plain = actions(dialplanXml({ ...first, recording: false }, { extension }));
  expect(plain).toContain("export pbx_session_id=${uuid}");
  expect(plain).toContain(`export pbx_business_id=${businessId}`);
  expect(plain).toContain("sched_hangup +21600 ALLOTTED_TIMEOUT");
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
  expect(
    later.some(
      (a) => a.includes("record_session") || a.startsWith("export") || a.startsWith("sched_hangup"),
    ),
  ).toBe(false);
});

test("extensions ring in FreeSWITCH for 20 s and divert on the bridge outcome", () => {
  const plain = { ...extension, forwardAlways: null };
  for (const call of [
    { ...base, context: "public", reason: "bridge" as const },
    // A menu entry, transfer, or forward to an extension.
    base,
    { ...base, forwarded: true },
  ]) {
    const xml = actions(dialplanXml(call, { extension: plain }));
    // Kamailio leaves busy and no-answer to FreeSWITCH, so the call keeps its session.
    expect(xml.find((a) => a.startsWith("bridge"))).toContain("sip_h_X-PBX-Forwarded=1");
    expect(xml).toContain("set call_timeout=20");
    expect(xml).toContain("set continue_on_fail=true");
    expect(xml.slice(-2)).toEqual([
      "set pbx_divert=${originate_disposition}",
      `transfer 101 XML business_${businessId}`,
    ]);
  }
});

test("dialing an extension with forward-always forwards unless the call was already forwarded", () => {
  expect(actions(dialplanXml(base, { extension })).at(-1)).toBe(
    `transfer 102 XML business_${businessId}`,
  );
  expect(
    actions(dialplanXml({ ...base, forwarded: true }, { extension })).some((a) =>
      a.startsWith("bridge"),
    ),
  ).toBe(true);
});

test("extension legs go back through Kamailio with trusted business context", () => {
  const xml = dialplanXml({ ...base, forwarded: true }, { extension });
  expect(actions(xml)).toContain(
    "bridge {sip_h_X-PBX-Trunk=${pbx_trunk_token}," +
      `sip_h_X-PBX-Business=${businessId},sip_h_X-PBX-Session=\${pbx_session_id},sip_h_X-PBX-Forwarded=1}[pbx_callee=101,pbx_leg_extension_id=${extensionId},api_on_answer=uuid_setvar \${uuid} pbx_answered_extension_id ${extensionId}]sofia/internal/101@\${pbx_kamailio}`,
  );
});

test("external numbers bridge through Kamailio, which routes them to a vendor", () => {
  const xml = actions(
    dialplanXml({ ...base, destination: "+12125550199" }, { external: "+12125550199" }),
  );
  expect(xml.at(-1)).toMatch(
    /^bridge \{sip_h_X-PBX-Trunk=\$\{pbx_trunk_token\},sip_h_X-PBX-Business=.*\}\[pbx_callee=\+12125550199\]sofia\/internal\/\+12125550199@\$\{pbx_kamailio\}$/,
  );
  // Forwards and menu entries reach them by transfer.
  const forwarded = { ...extension, forwardAlways: "+12125550199" };
  expect(actions(dialplanXml({ ...base, reason: "always" }, { extension: forwarded }))).toContain(
    `transfer +12125550199 XML business_${businessId}`,
  );
});

test("an extension's external call is outgoing, shows its number, and can be transferred", () => {
  const calling = { id: menuId, number: "102" };
  const xml = actions(
    dialplanXml(
      { ...base, context: "public", destination: "2125550199", extension: calling },
      { external: "2125550199" },
    ),
  );
  expect(xml).toContain("export pbx_direction=outgoing");
  expect(xml).toContain("export pbx_caller=102");
  expect(xml).toContain(`export pbx_extension_id=${menuId}`);
  expect(xml).toContain(`export force_transfer_context=business_${businessId}`);
  expect(xml).toContain("set effective_caller_id_number=102");
  expect(xml.at(-1)).toContain(`sip_h_X-PBX-Extension=${menuId}`);
  expect(xml.at(-1)).toMatch(/sofia\/internal\/2125550199@\$\{pbx_kamailio\}$/);
});

test("an extension with external numbers rings them with its devices, then diverts", () => {
  const ringing = { ...extension, forwardAlways: null, simultaneousNumbers: ["+12125550199"] };
  const xml = actions(dialplanXml(base, { extension: ringing }));
  expect(xml.find((a) => a.startsWith("bridge"))).toMatch(
    /sofia\/internal\/101@\$\{pbx_kamailio\},\[pbx_callee=\+12125550199\]sofia\/internal\/\+12125550199@\$\{pbx_kamailio\}$/,
  );
  expect(xml.at(-1)).toBe(`transfer 101 XML business_${businessId}`);
  // The diverted step forwards instead of ringing again.
  expect(actions(dialplanXml({ ...base, reason: "noanswer" }, { extension: ringing })).at(-1)).toBe(
    `transfer 300 XML business_${businessId}`,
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
      config: {
        kind: "ring_group" as const,
        strategy,
        members,
        timeoutSeconds: null,
        noAnswerDestination: "300",
      },
    },
    extensionIds: { "101": extensionId },
  });
  const simultaneous = actions(dialplanXml({ ...base, destination: "200" }, group("simultaneous")));
  // Each member's leg records whom it rang; 102 is not an enabled extension.
  expect(simultaneous.find((a) => a.startsWith("bridge"))).toContain(
    `[leg_timeout=10,pbx_callee=101,pbx_leg_extension_id=${extensionId},api_on_answer=uuid_setvar \${uuid} pbx_answered_extension_id ${extensionId}]sofia/internal/101@\${pbx_kamailio},[leg_timeout=15,pbx_callee=102]sofia/internal/102@`,
  );
  expect(simultaneous.at(-1)).toBe(`transfer 300 XML business_${businessId}`);
  const sequential = actions(dialplanXml({ ...base, destination: "200" }, group("sequential")));
  expect(sequential.find((a) => a.startsWith("bridge"))).toContain(
    "101@${pbx_kamailio}|[leg_timeout=15,pbx_callee=102]",
  );
});

test("a ring group without members takes its no-answer action at once", () => {
  const empty = {
    id: menuId,
    config: {
      kind: "ring_group" as const,
      strategy: "simultaneous" as const,
      members: [],
      timeoutSeconds: null,
      noAnswerDestination: "300",
    },
  };
  const xml = actions(
    dialplanXml({ ...base, destination: `feature_${menuId}` }, { feature: empty }),
  );
  expect(xml.some((a) => a.startsWith("bridge"))).toBe(false);
  expect(xml.at(-1)).toBe(`transfer 300 XML business_${businessId}`);
});

test("a ring group timeout cuts every member's ring time to fit", () => {
  const members = [
    { number: "101", seconds: 10 },
    { number: "102", seconds: 15 },
    { number: "103", seconds: 15 },
  ];
  expect(ringing(members, "simultaneous", 12).map((m) => m.seconds)).toEqual([10, 12, 12]);
  expect(ringing(members, "sequential", 18)).toEqual([
    { number: "101", seconds: 10 },
    { number: "102", seconds: 8 },
  ]);
  expect(ringing(members, "sequential", null)).toBe(members);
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

test("repeat replays an IVR menu from a digit, a timeout, or an invalid digit", () => {
  const repeating = {
    ...menu,
    config: {
      ...menu.config,
      entries: { "9": "repeat" },
      repeats: 0,
      timeoutDestination: "repeat",
      invalidDestination: "repeat",
    },
  };
  const result = { ...base, destination: `ivr_${menuId}_result`, tries: 3 };
  const replay = ["set pbx_ivr_tries=4", `transfer ivr_${menuId} XML business_${businessId}`];
  for (const digit of ["9", "", "5"])
    expect(actions(dialplanXml({ ...result, digit }, { feature: repeating })).slice(-2)).toEqual(
      replay,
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

test("incoming DID calls are accounted as incoming and ring the number's route in one step", () => {
  const did = "+16315550100";
  const xml = dialplanXml(
    { ...base, context: "public", did, destination: did },
    { extension: { ...extension, forwardAlways: null } },
  );
  expect(xml).toContain('<context name="public">');
  expect(xml).toContain('expression="^\\+16315550100$"');
  expect(xml).toContain('data="pbx_direction=incoming"');
  expect(xml).toContain(`data="pbx_did=${did}"`);
  expect(xml).toContain(`data="pbx_callee=${did}"`);
  // The first response rings the extension; the transfer after it only diverts a missed call.
  const steps = actions(xml);
  const bridge = steps.findIndex((step) => /^bridge .*sofia\/internal\/101@/.test(step));
  expect(bridge).toBeGreaterThan(-1);
  expect(steps.slice(0, bridge).some((step) => step.startsWith("transfer "))).toBe(false);
});

test("business hours route by the business's local clock", () => {
  const hours = [
    { day: "mon" as const, open: "09:00", close: "17:00" },
    { day: "sat" as const, open: "22:00", close: "24:00" },
  ];
  // 13:59 UTC on Monday is 09:59 in New York (daylight time), 14:59 in London.
  const monday = new Date("2026-06-01T13:59:00Z");
  expect(isOpen(hours, monday, "America/New_York")).toBe(true);
  expect(isOpen(hours, new Date("2026-06-01T12:59:00Z"), "America/New_York")).toBe(false);
  expect(isOpen(hours, new Date("2026-06-01T21:00:00Z"), "America/New_York")).toBe(false);
  // 03:30 UTC on Sunday is 23:30 on Saturday in New York.
  expect(isOpen(hours, new Date("2026-06-07T03:30:00Z"), "America/New_York")).toBe(true);
  expect(isOpen(hours, new Date("2026-06-07T03:30:00Z"), "UTC")).toBe(false);

  const schedule = {
    id: menuId,
    config: {
      kind: "schedule" as const,
      hours,
      openDestination: "101",
      closedDestination: "vm:101",
    },
  };
  const route = (now: Date) =>
    dialplanXml({ ...base, destination: `feature_${menuId}`, now }, { feature: schedule });
  expect(route(monday)).toContain(`data="101 XML business_${businessId}"`);
  expect(route(new Date("2026-06-01T22:00:00Z"))).toContain(
    `data="vm_101 XML business_${businessId}"`,
  );
});

test("blocked incoming callers are rejected and recorded as blocked", () => {
  const did = "+16315550100";
  const xml = dialplanXml({ ...base, context: "public", did, destination: did }, { blocked: true });
  expect(xml).toContain('data="pbx_direction=incoming"');
  expect(xml).toContain('data="pbx_outcome=blocked"');
  expect(xml).toContain('data="CALL_REJECTED"');
});
