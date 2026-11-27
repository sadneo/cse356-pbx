import { expect, test } from "vitest";
import { kamailioLeg, parseFreeSwitchCdr, parseKamailioSpool } from "../src/cdr.ts";
import { directoryXml } from "../src/xml.ts";

const id = "11111111-1111-4111-8111-111111111111";
const variables = {
  uuid: id,
  pbx_business_id: id,
  pbx_direction: "outgoing",
  start_epoch: "1700000000",
  answer_epoch: "1700000002",
  end_epoch: "1700000012",
  billsec: "10",
};

test("external B-legs are retained rather than discarded", () => {
  const result = parseFreeSwitchCdr({
    variables: { ...variables, is_outbound: "true", pbx_external: "true", pbx_vendor: "us" },
  });
  expect(result.external).toBe(true);
  expect(result.answeredSeconds).toBe(10);
  expect(result.outcome).toBe("answered");
});

test("a leg whose external call Kamailio refused is blocked, unlike a vendor's refusal", () => {
  const refused = { ...variables, answer_epoch: "0", billsec: "0", hangup_cause: "CALL_REJECTED" };
  expect(
    parseFreeSwitchCdr({
      variables: { ...refused, sip_invite_failure_phrase: "Blocked international_not_enabled" },
    }).outcome,
  ).toBe("blocked");
  expect(
    parseFreeSwitchCdr({ variables: { ...refused, sip_invite_failure_phrase: "Forbidden" } })
      .outcome,
  ).toBe("busy");
});

test("a leg that rang without being answered is no_answer, not failed", () => {
  const unanswered = { ...variables, answer_epoch: "0", billsec: "0" };
  // Another phone answered, the caller hung up, or the caller's bridge timed out.
  for (const hangup_cause of ["LOSE_RACE", "ORIGINATOR_CANCEL"])
    expect(parseFreeSwitchCdr({ variables: { ...unanswered, hangup_cause } }).outcome).toBe(
      "no_answer",
    );
  const caller = { ...unanswered, hangup_cause: "NORMAL_CLEARING" };
  expect(
    parseFreeSwitchCdr({ variables: { ...caller, originate_disposition: "NO_ANSWER" } }).outcome,
  ).toBe("no_answer");
  expect(
    parseFreeSwitchCdr({ variables: { ...caller, originate_disposition: "USER_BUSY" } }).outcome,
  ).toBe("busy");
  expect(parseFreeSwitchCdr({ variables: caller }).outcome).toBe("failed");
  // An answered leg keeps its outcome whatever an earlier bridge did.
  expect(
    parseFreeSwitchCdr({ variables: { ...variables, originate_disposition: "NO_ANSWER" } }).outcome,
  ).toBe("answered");
});

test("a leg placed to an extension names it and its number", () => {
  const leg = parseFreeSwitchCdr({
    variables: {
      ...variables,
      pbx_callee: "101",
      pbx_leg_extension_id: id,
      pbx_extension_id: undefined,
    },
  });
  expect(leg).toMatchObject({ callee: "101", extensionId: id });
});

test("an incoming caller's leg names the extension that answered it", () => {
  const answered = "22222222-2222-4222-8222-222222222222";
  const incoming = { ...variables, pbx_direction: "incoming", pbx_callee: "+16315550100" };
  expect(
    parseFreeSwitchCdr({ variables: { ...incoming, pbx_answered_extension_id: answered } })
      .extensionId,
  ).toBe(answered);
  // An internal caller's leg keeps the calling extension.
  expect(
    parseFreeSwitchCdr({
      variables: { ...variables, pbx_extension_id: id, pbx_answered_extension_id: answered },
    }).extensionId,
  ).toBe(id);
});

test.each(["0", "1700000002"])(
  "an incoming leg keeps its routed extension without a phone answer (answer epoch %s)",
  (answerEpoch) => {
    const target = "22222222-2222-4222-8222-222222222222";
    const leg = parseFreeSwitchCdr({
      variables: {
        ...variables,
        pbx_direction: "incoming",
        pbx_callee: "+16315550100",
        pbx_target_extension_id: target,
        answer_epoch: answerEpoch,
        billsec: answerEpoch === "0" ? "0" : "10",
      },
    });
    expect(leg).toMatchObject({ extensionId: target, extensionIds: [target] });
  },
);

test("routing preserves the calling and answering extensions", () => {
  const target = "22222222-2222-4222-8222-222222222222";
  const answered = "33333333-3333-4333-8333-333333333333";
  const input = {
    ...variables,
    pbx_target_extension_id: target,
    pbx_answered_extension_id: answered,
  };
  expect(parseFreeSwitchCdr({ variables: { ...input, pbx_direction: "incoming" } })).toMatchObject({
    extensionId: answered,
    extensionIds: [answered, target],
  });
  expect(parseFreeSwitchCdr({ variables: { ...input, pbx_extension_id: id } })).toMatchObject({
    extensionId: id,
    extensionIds: [id, answered, target],
  });
});

test("a forwarded incoming call keeps its original and final extensions", () => {
  const first = "22222222-2222-4222-8222-222222222222";
  const last = "33333333-3333-4333-8333-333333333333";
  const leg = parseFreeSwitchCdr({
    variables: {
      ...variables,
      pbx_direction: "incoming",
      pbx_callee: "+16315550100",
      pbx_target_extension_id: last,
      pbx_target_extension_ids: `:${first}:${last}:${last}`,
      pbx_answered_extension_id: last,
    },
  });
  expect(leg.extensionId).toBe(last);
  expect(new Set(leg.extensionIds)).toEqual(new Set([first, last]));
  expect(leg.extensionIds).toHaveLength(2);
});

test("routing history fits the hop limit and still validates every extension ID", () => {
  const targets = Array.from(
    { length: 21 },
    (_, i) => `22222222-2222-4222-8222-${String(i).padStart(12, "0")}`,
  );
  const input = {
    ...variables,
    pbx_extension_id: id,
    pbx_target_extension_id: targets.at(-1),
    pbx_target_extension_ids: `:${targets.join(":")}`,
  };
  expect(parseFreeSwitchCdr({ variables: input }).extensionIds).toEqual([id, ...targets]);
  expect(() =>
    parseFreeSwitchCdr({
      variables: {
        ...input,
        pbx_target_extension_ids: ":not-an-extension-id",
      },
    }),
  ).toThrowError(expect.objectContaining({ status: 400 }));
});

test("CDRs require tenant attribution and coherent timestamps", () => {
  expect(() =>
    parseFreeSwitchCdr({ variables: { ...variables, pbx_business_id: undefined } }),
  ).toThrowError(expect.objectContaining({ status: 400 }));
  expect(() =>
    parseFreeSwitchCdr({ variables: { ...variables, end_epoch: "1600000000" } }),
  ).toThrowError(expect.objectContaining({ status: 400 }));
  expect(() =>
    parseFreeSwitchCdr({ variables: { ...variables, uuid: "not-a-uuid" } }),
  ).toThrowError(expect.objectContaining({ status: 400 }));
});

test("CDRs name a known PSTN vendor or none", () => {
  expect(parseFreeSwitchCdr({ variables: { ...variables, pbx_vendor: "intl" } }).vendor).toBe(
    "intl",
  );
  expect(parseFreeSwitchCdr({ variables }).vendor).toBeNull();
  expect(() => parseFreeSwitchCdr({ variables: { ...variables, pbx_vendor: "US" } })).toThrowError(
    expect.objectContaining({ status: 400 }),
  );
  expect(() =>
    parseFreeSwitchCdr({ variables: { ...variables, pbx_external: "true" } }),
  ).toThrowError(expect.objectContaining({ status: 400 }));
});

test("directory XML escapes names and refuses disabled accounts", () => {
  const extension = {
    id,
    businessId: id,
    assignedUserId: null,
    number: "101",
    displayName: 'A < B & "C"',
    sipUsername: "test",
    sipHa1: "a".repeat(32),
    enabled: true,
    forwardAlways: null,
    forwardBusy: null,
    forwardNoAnswer: null,
    revision: 1,
  };
  expect(directoryXml(extension, "sip.example.com")).toContain("A &lt; B &amp; &quot;C&quot;");
  expect(directoryXml({ ...extension, enabled: false }, "sip.example.com")).toContain("not found");
});

test("Kamailio dialogs become internal legs with SIP-code outcomes", () => {
  const row = {
    id,
    businessId: id,
    extensionId: id,
    caller: "102",
    callee: "101",
    startedAt: new Date("2026-11-12T12:00:00Z"),
    answeredAt: new Date("2026-11-12T12:00:02Z"),
    endedAt: new Date("2026-11-12T12:00:33.900Z"),
    sipCode: 200,
    vendor: null,
    did: null,
    sessionId: null,
    blocked: false,
  };
  expect(kamailioLeg(row)).toMatchObject({
    source: "kamailio",
    sourceLegId: id,
    sessionId: id,
    direction: "internal",
    external: false,
    answeredSeconds: 31,
    outcome: "answered",
  });
  const failed = { ...row, answeredAt: null };
  expect(kamailioLeg({ ...failed, sipCode: 486 })).toMatchObject({
    outcome: "busy",
    answeredSeconds: 0,
  });
  expect(kamailioLeg({ ...failed, sipCode: 487 }).outcome).toBe("no_answer");
  expect(kamailioLeg({ ...failed, sipCode: 500 }).outcome).toBe("failed");
});

test("a direct call's leg lists both extensions, so either one finds it", () => {
  const callee = "22222222-2222-4222-8222-222222222222";
  const row = {
    id,
    businessId: id,
    extensionId: id,
    caller: "104",
    callee: "103",
    startedAt: new Date("2026-11-12T12:00:00Z"),
    answeredAt: null,
    endedAt: new Date("2026-11-12T12:00:10Z"),
    sipCode: 487,
    vendor: null,
    did: null,
    sessionId: null,
    blocked: false,
  };
  expect(kamailioLeg(row, callee)).toMatchObject({ extensionId: id, extensionIds: [id, callee] });
  expect(kamailioLeg(row).extensionIds).toEqual([id]);
});

test("a FreeSWITCH leg lists the calling, rung, and answering extensions once each", () => {
  const answered = "22222222-2222-4222-8222-222222222222";
  const leg = parseFreeSwitchCdr({
    variables: {
      ...variables,
      pbx_direction: "internal",
      pbx_extension_id: id,
      pbx_leg_extension_id: answered,
      pbx_answered_extension_id: answered,
      pbx_target_extension_id: answered,
    },
  });
  expect(leg.extensionIds).toEqual([id, answered]);
  expect(parseFreeSwitchCdr({ variables }).extensionIds).toEqual([]);
});

test("Kamailio PSTN legs are outgoing external legs, joined to FreeSWITCH's session if any", () => {
  const session = "33333333-3333-4333-8333-333333333333";
  const row = {
    id,
    businessId: id,
    extensionId: null,
    caller: "+16315550123",
    callee: "+12125550199",
    startedAt: new Date("2026-11-12T12:00:00Z"),
    answeredAt: new Date("2026-11-12T12:00:02Z"),
    endedAt: new Date("2026-11-12T12:00:12Z"),
    sipCode: 200,
    vendor: "us" as const,
    did: "+16315550100",
    sessionId: session,
    blocked: false,
  };
  expect(kamailioLeg(row)).toMatchObject({
    sourceLegId: id,
    sessionId: session,
    direction: "outgoing",
    external: true,
    vendor: "us",
    did: "+16315550100",
    answeredSeconds: 10,
  });
  expect(kamailioLeg({ ...row, sessionId: null }).sessionId).toBe(id);
});

test("blocked PSTN calls are outgoing, unbilled, and keep their outcome", () => {
  const row = {
    id,
    businessId: id,
    extensionId: id,
    caller: "102",
    callee: "+12045550100",
    startedAt: new Date("2026-11-12T12:00:00Z"),
    answeredAt: null,
    endedAt: new Date("2026-11-12T12:00:00Z"),
    sipCode: 403,
    vendor: null,
    did: null,
    sessionId: null,
    blocked: true,
  };
  expect(kamailioLeg(row)).toMatchObject({
    direction: "outgoing",
    external: false,
    vendor: null,
    answeredSeconds: 0,
    outcome: "blocked",
  });
});

test("Kamailio spool files parse as dialog records and reject the whole file on a bad line", () => {
  const line = (fields: object) =>
    JSON.stringify({
      callId: "call@host",
      fromTag: "tag",
      businessId: id,
      extensionId: id,
      caller: "102",
      callee: "101",
      startedAt: 1700000000.25,
      answeredAt: 1700000002,
      endedAt: 1700000012.5,
      sipCode: 200,
      ...fields,
    });
  // Kamailio writes blank heartbeat lines so its file rotates on time.
  expect(
    parseKamailioSpool(
      `\n${line({})}\n\n${line({ extensionId: "", answeredAt: 0, sipCode: 487, vendor: "", did: "", sessionId: "" })}\n${line({ vendor: "intl", did: "+16315550100", sessionId: id, blocked: "" })}\n${line({ sipCode: 403, answeredAt: 0, blocked: "true" })}\n`,
    ),
  ).toEqual([
    expect.objectContaining({
      extensionId: id,
      startedAt: new Date(1700000000250),
      answeredAt: new Date(1700000002000),
      endedAt: new Date(1700000012500),
    }),
    expect.objectContaining({ extensionId: null, answeredAt: null, sipCode: 487, vendor: null }),
    expect.objectContaining({ vendor: "intl", did: "+16315550100", sessionId: id }),
    expect.objectContaining({ sipCode: 403, blocked: true }),
  ]);
  expect(parseKamailioSpool("\n\n")).toEqual([]);
  for (const bad of [
    `${line({})}\n{"callId"`,
    line({ businessId: "" }),
    line({ endedAt: 0 }),
    line({ vendor: "xx" }),
  ])
    expect(() => parseKamailioSpool(bad)).toThrowError(expect.objectContaining({ status: 400 }));
});
