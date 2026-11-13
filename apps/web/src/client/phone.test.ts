import { expect, test, vi } from "vitest";
import { SessionState, Web } from "sip.js";
import { Phone } from "./phone.ts";

vi.mock("./api.ts", () => ({ api: {} }));

function session(rtp = true, pending = "") {
  const sendDtmf = vi.fn().mockReturnValue(rtp);
  const handler = Object.create(Web.SessionDescriptionHandler.prototype);
  Object.defineProperty(handler, "peerConnection", {
    value: { getSenders: () => [{ dtmf: { toneBuffer: pending } }] },
  });
  handler.sendDtmf = sendDtmf;
  return {
    state: SessionState.Established,
    sessionDescriptionHandler: handler,
    info: vi.fn().mockResolvedValue(undefined),
  };
}

function phone(current?: object, consultation?: object) {
  const instance = new Phone({} as HTMLAudioElement, vi.fn(), vi.fn());
  Object.assign(instance, { current, consultation });
  return instance;
}

test("DTMF uses RTP without also sending SIP INFO", async () => {
  const call = session();
  await phone(call).dtmf("1");
  expect(call.sessionDescriptionHandler.sendDtmf).toHaveBeenCalledWith("1", {
    duration: 160,
    interToneGap: 70,
  });
  expect(call.info).not.toHaveBeenCalled();
});

test("rapid key presses preserve queued RTP digits", async () => {
  const call = session(true, "3");
  await phone(call).dtmf("1");
  expect(call.sessionDescriptionHandler.sendDtmf).toHaveBeenCalledWith("31", {
    duration: 160,
    interToneGap: 70,
  });
  expect(call.info).not.toHaveBeenCalled();
});

test("DTMF falls back to SIP INFO when RTP cannot send", async () => {
  const call = session(false);
  await phone(call).dtmf("#");
  expect(call.info).toHaveBeenCalledExactlyOnceWith({
    requestOptions: {
      body: {
        contentDisposition: "render",
        contentType: "application/dtmf-relay",
        content: "Signal=#\r\nDuration=160",
      },
    },
  });
});

test("DTMF falls back to SIP INFO without a WebRTC handler", async () => {
  const call = { ...session(), sessionDescriptionHandler: undefined };
  await phone(call).dtmf("2");
  expect(call.info).toHaveBeenCalledOnce();
});

test("DTMF goes to the established consultation call", async () => {
  const current = session();
  const consultation = session();
  await phone(current, consultation).dtmf("3");
  expect(consultation.sessionDescriptionHandler.sendDtmf).toHaveBeenCalledWith("3", {
    duration: 160,
    interToneGap: 70,
  });
  expect(current.sessionDescriptionHandler.sendDtmf).not.toHaveBeenCalled();
  expect(consultation.info).not.toHaveBeenCalled();
});

test("DTMF requires an established call", async () => {
  await expect(phone().dtmf("1")).rejects.toThrow("No active call");
  const call = { ...session(), state: SessionState.Initial };
  await expect(phone(call).dtmf("1")).rejects.toThrow("No active call");
  expect(call.info).not.toHaveBeenCalled();
});
