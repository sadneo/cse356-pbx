import { describe, expect, it } from "vitest";
import { parseCdr } from "./cdr";

const callUuid = "77777777-7777-4777-8777-777777777777";
const tenantId = "11111111-1111-4111-8111-111111111111";
const flowId = "33333333-3333-4333-8333-333333333333";

const sample = {
  variables: {
    uuid: callUuid,
    start_epoch: "1767801600",
    answer_epoch: "1767801602",
    end_epoch: "1767801660",
    duration: "60",
    billsec: "58",
    hangup_cause: "NORMAL_CLEARING",
    tenant_id: tenantId,
    ivr_flow_id: flowId,
    read_codec: "PCMU",
    write_codec: "PCMU",
    sip_user_agent: "SIPp/v3.6.1",
  },
  callflow: [
    {
      caller_profile: {
        caller_id_number: "103",
        destination_number: "+15551230001",
        context: "public",
      },
    },
  ],
};

describe("parseCdr", () => {
  it("extracts the fields we store", () => {
    const cdr = parseCdr(sample);
    expect(cdr).toMatchObject({
      callUuid,
      tenantId,
      ivrFlowId: flowId,
      callerNumber: "103",
      calleeNumber: "+15551230001",
      durationSec: 60,
      billSec: 58,
      hangupCause: "NORMAL_CLEARING",
    });
    expect(cdr?.startedAt.toISOString()).toBe("2026-01-07T16:00:00.000Z");
    expect(cdr?.answeredAt?.toISOString()).toBe("2026-01-07T16:00:02.000Z");
    expect(cdr?.details).toMatchObject({
      readCodec: "PCMU",
      userAgent: "SIPp/v3.6.1",
      context: "public",
    });
  });

  it("reports the dialled number even when IVR transfers replaced the destination", () => {
    // Every IVR step is a transfer to an internal "node~..." extension; the CDR lists the newest
    // step first and the original destination last.
    const cdr = parseCdr({
      variables: { ...sample.variables, sip_req_user: "%2B15551230001" },
      callflow: [
        { caller_profile: { caller_id_number: "103", destination_number: "node~v~kitchen" } },
        { caller_profile: { caller_id_number: "103", destination_number: "+15551230001" } },
      ],
    });
    expect(cdr?.calleeNumber).toBe("+15551230001");

    const withoutVariable = parseCdr({
      variables: sample.variables,
      callflow: [
        { caller_profile: { destination_number: "node~v~kitchen" } },
        { caller_profile: { destination_number: "+15551230001" } },
      ],
    });
    expect(withoutVariable?.calleeNumber).toBe("+15551230001");
  });

  it("treats a missing answer time as an unanswered call", () => {
    const cdr = parseCdr({ ...sample, variables: { ...sample.variables, answer_epoch: "0" } });
    expect(cdr?.answeredAt).toBeNull();
    expect(cdr?.outcome).toBe("failed");
  });

  it("records a blocked call from the dialplan tag even when the SIP cause is CALL_REJECTED", () => {
    const cdr = parseCdr({
      ...sample,
      variables: {
        ...sample.variables,
        answer_epoch: "0",
        hangup_cause: "CALL_REJECTED",
        pbx_outcome: "blocked",
      },
    });
    expect(cdr?.outcome).toBe("blocked");
  });

  it("classifies an answered call", () => {
    expect(parseCdr(sample)?.outcome).toBe("answered");
  });

  it("ignores ids that are not UUIDs so they can never hit a foreign key", () => {
    const cdr = parseCdr({
      ...sample,
      variables: { ...sample.variables, tenant_id: "not-a-uuid", ivr_flow_id: "1' OR '1'='1" },
    });
    expect(cdr?.tenantId).toBeNull();
    expect(cdr?.ivrFlowId).toBeNull();
  });

  it("falls back to SIP variables when the call flow is missing", () => {
    const cdr = parseCdr({
      variables: { ...sample.variables, sip_from_user: "104", sip_req_user: "555" },
    });
    expect(cdr?.callerNumber).toBe("104");
    expect(cdr?.calleeNumber).toBe("555");
  });

  it("keeps malformed percent-encoding as-is instead of failing the whole record", () => {
    const cdr = parseCdr({
      variables: { ...sample.variables, sip_from_user: "104", sip_req_user: "100%" },
    });
    expect(cdr?.calleeNumber).toBe("100%");
  });

  it("rejects documents that are not call records", () => {
    expect(parseCdr(null)).toBeNull();
    expect(parseCdr({})).toBeNull();
    expect(parseCdr({ variables: { uuid: "abc", start_epoch: "1", end_epoch: "2" } })).toBeNull();
    expect(
      parseCdr({ variables: { uuid: callUuid, start_epoch: "0", end_epoch: "0" } }),
    ).toBeNull();
  });

  it("reads billing tags from channel variables", () => {
    const cdr = parseCdr({
      ...sample,
      variables: {
        ...sample.variables,
        pbx_direction: "outgoing",
        pbx_did: "+15551230001",
        pbx_bill_number: "+12015550101",
        extension_number: "103",
      },
    });
    expect(cdr).toMatchObject({
      directionHint: "outgoing",
      didNumber: "+15551230001",
      billNumber: "+12015550101",
      extensionNumber: "103",
    });
  });

  it("ignores originated B-legs so PSTN time is not billed twice", () => {
    expect(
      parseCdr({
        ...sample,
        variables: { ...sample.variables, is_outbound: "true" },
      }),
    ).toBeNull();
  });
});
