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
      `\n${line({})}\n\n${line({ extensionId: "", answeredAt: 0, sipCode: 487 })}\n`,
    ),
  ).toEqual([
    expect.objectContaining({
      extensionId: id,
      startedAt: new Date(1700000000250),
      answeredAt: new Date(1700000002000),
      endedAt: new Date(1700000012500),
    }),
    expect.objectContaining({ extensionId: null, answeredAt: null, sipCode: 487 }),
  ]);
  expect(parseKamailioSpool("\n\n")).toEqual([]);
  for (const bad of [`${line({})}\n{"callId"`, line({ businessId: "" }), line({ endedAt: 0 })])
    expect(() => parseKamailioSpool(bad)).toThrowError(expect.objectContaining({ status: 400 }));
});

test("unanswered legs take their outcome from the SIP failure reply", () => {
  const unanswered = { ...variables, answer_epoch: "0", billsec: "0" };
  const outcome = (status: string, hangup_cause: string) =>
    parseFreeSwitchCdr({
      variables: { ...unanswered, hangup_cause, sip_invite_failure_status: status },
    }).outcome;
  // FreeSWITCH reports 402, 403, and 603 alike as CALL_REJECTED.
  expect(outcome("402", "CALL_REJECTED")).toBe("failed");
  expect(outcome("403", "CALL_REJECTED")).toBe("failed");
  expect(outcome("603", "CALL_REJECTED")).toBe("busy");
  expect(outcome("404", "UNALLOCATED_NUMBER")).toBe("failed");
  expect(outcome("486", "USER_BUSY")).toBe("busy");
  expect(outcome("480", "NO_USER_RESPONSE")).toBe("no_answer");
  expect(outcome("503", "NORMAL_TEMPORARY_FAILURE")).toBe("failed");
});
