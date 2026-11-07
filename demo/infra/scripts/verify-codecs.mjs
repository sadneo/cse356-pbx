#!/usr/bin/env node
/**
 * Verifies the RTPEngine codec policy of the dev stack end to end.
 *
 * What it does
 * ------------
 * 1. Reads the RTPEngine flag strings that Kamailio uses from infra/kamailio/kamailio.cfg.tmpl
 *    (route[RTP_FLAGS]), so this script and the SIP config can never drift apart.
 * 2. Talks to RTPEngine directly over the ng protocol and simulates the three call legs that exist
 *    in the platform: an external SIP phone, FreeSWITCH and (for the SDP checks) a browser.
 * 3. For every codec a phone may speak (PCMU, PCMA, G.729, G.723.1, Opus) it negotiates a call
 *    with FreeSWITCH, then pushes real RTP through RTPEngine in both directions and checks that the
 *    far end receives the codec it negotiated. That proves transcoding works for each pair.
 * 4. Checks the SDP that RTPEngine produces for WebRTC <-> plain RTP bridging.
 *
 * Usage: pnpm stack:up && pnpm verify:codecs
 * Environment: RTPENGINE_NG_PORT (default 22222, published on 127.0.0.1 by docker-compose),
 *              RTP_HOST (default 127.0.0.1, where RTPENGINE media ports are published).
 */
import dgram from "node:dgram";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createNgClient } from "./lib/ng.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const NG_PORT = Number(process.env.RTPENGINE_NG_PORT ?? 22222);
const RTP_HOST = process.env.RTP_HOST ?? "127.0.0.1";

const ngClient = createNgClient({ port: NG_PORT });
/** Sends one ng command and resolves with the decoded response dictionary. */
const ng = (dictionary) => ngClient.request(dictionary);

// ---------------------------------------------------------------------------------------------
// Flag translation: Kamailio rtpengine flag string -> ng dictionary
// ---------------------------------------------------------------------------------------------

/** Reads the three RTP_FLAGS strings from the Kamailio template. */
function loadKamailioFlags() {
  const template = readFileSync(join(here, "..", "kamailio", "kamailio.cfg.tmpl"), "utf8");
  const routeStart = template.indexOf("route[RTP_FLAGS]");
  if (routeStart < 0) throw new Error("route[RTP_FLAGS] not found in kamailio.cfg.tmpl");
  const body = template.slice(routeStart, template.indexOf("\n}\n", routeStart));
  const strings = [...body.matchAll(/\$var\(rtp_f\) = "([^"]+)";/g)].map((match) => match[1]);
  const flags = {};
  for (const value of strings) {
    if (value.includes("UDP/TLS/RTP/SAVPF")) flags.webrtc = value;
    else if (value.includes("codec-transcode-G729")) flags.phone = value;
    else flags.fs = value;
  }
  for (const key of ["webrtc", "phone", "fs"]) {
    if (!flags[key]) throw new Error(`no ${key} flag string found in route[RTP_FLAGS]`);
  }
  return flags;
}

/** Mirrors how the Kamailio rtpengine module turns flag tokens into ng keys. */
function toNg(flagString, direction) {
  const ngFlags = { replace: [], flags: [], codec: {}, SDES: [] };
  for (const token of flagString.split(/\s+/).filter(Boolean)) {
    if (token === "replace-origin") ngFlags.replace.push("origin");
    else if (token === "replace-session-connection") ngFlags.replace.push("session-connection");
    else if (token === "generate-mid") ngFlags.flags.push("generate mid");
    else if (token.startsWith("ICE=")) ngFlags.ICE = token.slice(4);
    else if (token.startsWith("DTLS=")) ngFlags.DTLS = token.slice(5);
    else if (token.startsWith("SDES=")) ngFlags.SDES.push(token.slice(5));
    else if (token.startsWith("rtcp-mux-")) (ngFlags["rtcp-mux"] ??= []).push(token.slice(9));
    else if (token.startsWith("codec-strip-")) (ngFlags.codec.strip ??= []).push(token.slice(12));
    else if (token.startsWith("codec-transcode-")) {
      (ngFlags.codec.transcode ??= []).push(token.slice(16));
    } else if (token.includes("/")) ngFlags["transport protocol"] = token;
    else throw new Error(`unknown flag token: ${token}`);
  }
  if (ngFlags.SDES.length === 0) delete ngFlags.SDES;
  if (ngFlags.flags.length === 0) delete ngFlags.flags;
  if (direction) ngFlags.direction = direction;
  return ngFlags;
}

// ---------------------------------------------------------------------------------------------
// Codecs and SDP helpers
// ---------------------------------------------------------------------------------------------

/** Codec descriptions: static payload type, SDP rtpmap, RTP clock step per packet and a payload. */
const CODECS = {
  PCMU: { pt: 0, rtpmap: "PCMU/8000", step: 160, payload: () => Buffer.alloc(160, 0xff) },
  PCMA: { pt: 8, rtpmap: "PCMA/8000", step: 160, payload: () => Buffer.alloc(160, 0xd5) },
  G729: { pt: 18, rtpmap: "G729/8000", step: 160, payload: () => Buffer.alloc(20, 0x5a) },
  G723: {
    pt: 4,
    rtpmap: "G723/8000",
    step: 240,
    // 24-byte 6.3 kbit/s frame: the two lowest bits of the first octet select the frame type (00).
    payload: () => Buffer.concat([Buffer.from([0x00]), Buffer.alloc(23, 0x33)]),
  },
  opus: {
    pt: 111,
    rtpmap: "opus/48000/2",
    fmtp: "minptime=10;useinbandfec=1",
    step: 960,
    // A valid 20 ms Opus silence frame.
    payload: () => Buffer.from([0xf8, 0xff, 0xfe]),
  },
};

/** Builds a plain RTP SDP offering/answering the given codec names. */
function buildSdp({ ip, port, codecs, ptOverrides = {} }) {
  const entries = codecs.map((name) => ({ name, pt: ptOverrides[name] ?? CODECS[name].pt }));
  return [
    "v=0",
    `o=- 1 1 IN IP4 ${ip}`,
    "s=-",
    `c=IN IP4 ${ip}`,
    "t=0 0",
    `m=audio ${port} RTP/AVP ${entries.map((entry) => entry.pt).join(" ")}`,
    ...entries.flatMap(({ name, pt }) => [
      `a=rtpmap:${pt} ${CODECS[name].rtpmap}`,
      ...(CODECS[name].fmtp ? [`a=fmtp:${pt} ${CODECS[name].fmtp}`] : []),
    ]),
    "a=sendrecv",
    "",
  ].join("\r\n");
}

/** Extracts connection address, port, protocol and codecs from an SDP. */
function parseSdp(sdp) {
  const lines = sdp.split(/\r?\n/);
  const media = lines.find((line) => line.startsWith("m=audio")) ?? "";
  const [, port, proto, ...payloadTypes] = media.slice(2).split(" ");
  const rtpmaps = new Map(
    lines
      .filter((line) => line.startsWith("a=rtpmap:"))
      .map((line) => {
        const [pt, name] = line.slice(9).split(" ");
        return [Number(pt), name.split("/")[0]];
      }),
  );
  const formats = payloadTypes.map((value) => {
    const pt = Number(value);
    return {
      pt,
      name: rtpmaps.get(pt) ?? { 0: "PCMU", 8: "PCMA", 4: "G723", 18: "G729" }[pt] ?? `pt${pt}`,
    };
  });
  const connection = lines.find((line) => line.startsWith("c=")) ?? "";
  return {
    ip: connection.split(" ")[2],
    port: Number(port),
    proto,
    formats: formats.filter((format) => format.name !== "telephone-event"),
    text: sdp,
  };
}

// ---------------------------------------------------------------------------------------------
// RTP helpers
// ---------------------------------------------------------------------------------------------

function openSocket() {
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    socket.bind(0, "0.0.0.0", () => resolve(socket));
  });
}

/** Sends `count` RTP packets of one codec at real-time pace. */
async function sendRtp(socket, port, codecName, payloadType, count) {
  const codec = CODECS[codecName];
  const ssrc = 0x5042 + payloadType;
  const packetsPerSecond = codecName === "G723" ? 33.3 : 50;
  for (let index = 0; index < count; index += 1) {
    const header = Buffer.alloc(12);
    header[0] = 0x80;
    header[1] = payloadType & 0x7f;
    header.writeUInt16BE(index & 0xffff, 2);
    header.writeUInt32BE((index * codec.step) >>> 0, 4);
    header.writeUInt32BE(ssrc, 8);
    socket.send(Buffer.concat([header, codec.payload()]), port, RTP_HOST);
    await new Promise((resolve) => setTimeout(resolve, 1000 / packetsPerSecond));
  }
}

/** Collects the payload types of all RTP packets that arrive on a socket. */
function collectRtp(socket) {
  const received = [];
  socket.on("message", (message) => {
    if (message.length > 12 && message[0] >> 6 === 2) received.push(message[1] & 0x7f);
  });
  return received;
}

// ---------------------------------------------------------------------------------------------
// Test cases
// ---------------------------------------------------------------------------------------------

const results = [];
function record(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

/**
 * Negotiates a call between leg A (offerer) and leg B (answerer) through RTPEngine and pushes RTP
 * both ways. `aOffer` lists the codecs leg A offers, `bPick` is the one codec leg B answers with.
 * Leg A then sends whichever codec RTPEngine put first in the answer it receives.
 */
async function mediaCase({ title, offerFlags, answerFlags, offerDirection, aOffer, bPick, aIp }) {
  const callId = `verify-${title.replace(/\W+/g, "-")}-${Date.now()}`;
  const socketA = await openSocket();
  const socketB = await openSocket();
  try {
    const offer = await ng({
      command: "offer",
      "call-id": callId,
      "from-tag": "a",
      sdp: buildSdp({ ip: aIp, port: socketA.address().port, codecs: aOffer }),
      ...toNg(offerFlags, offerDirection),
    });
    if (offer.result !== "ok") return record(title, false, `offer: ${JSON.stringify(offer)}`);
    const offered = parseSdp(offer.sdp);

    const choice = offered.formats.find((format) => format.name === bPick);
    if (!choice) {
      return record(
        title,
        false,
        `${bPick} not offered to leg B (offered: ${offered.formats.map((f) => f.name)})`,
      );
    }

    const answer = await ng({
      command: "answer",
      "call-id": callId,
      "from-tag": "a",
      "to-tag": "b",
      sdp: buildSdp({
        ip: "172.28.0.1",
        port: socketB.address().port,
        codecs: [bPick],
        ptOverrides: { [bPick]: choice.pt },
      }),
      ...toNg(answerFlags),
    });
    if (answer.result !== "ok") return record(title, false, `answer: ${JSON.stringify(answer)}`);
    const answered = parseSdp(answer.sdp);

    // Leg A must be answered with one of the codecs it offered, never with something it cannot decode.
    const aReceives = answered.formats[0];
    if (!aReceives || !aOffer.includes(aReceives.name)) {
      return record(
        title,
        false,
        `leg A is answered with ${aReceives?.name}, it offered ${aOffer}`,
      );
    }
    if (aOffer.length === 1 && answered.formats.length !== 1) {
      return record(
        title,
        false,
        `leg A offered one codec but the answer lists ${answered.formats.length}`,
      );
    }

    const gotA = collectRtp(socketA);
    const gotB = collectRtp(socketB);
    await Promise.all([
      sendRtp(socketA, answered.port, aReceives.name, aReceives.pt, 60),
      sendRtp(socketB, offered.port, bPick, choice.pt, 60),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 400));

    const aOk = gotA.filter((pt) => pt === aReceives.pt).length >= 3;
    const bOk = gotB.filter((pt) => pt === choice.pt).length >= 3;
    record(
      title,
      aOk && bOk,
      `A<-B ${gotA.length} pkts pt=${[...new Set(gotA)]}, B<-A ${gotB.length} pkts pt=${[...new Set(gotB)]}` +
        `, A sees ${answered.ip}, B sees ${offered.ip}`,
    );
  } finally {
    await ng({ command: "delete", "call-id": callId, "from-tag": "a" }).catch(() => undefined);
    socketA.close();
    socketB.close();
  }
}

const browserOffer = [
  "v=0",
  "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0",
  "a=msid-semantic: WMS",
  "m=audio 54321 UDP/TLS/RTP/SAVPF 111 0 8",
  "c=IN IP4 192.168.1.20",
  "a=rtcp:54321 IN IP4 192.168.1.20",
  "a=ice-ufrag:abcd",
  "a=ice-pwd:0123456789abcdef01234567",
  "a=fingerprint:sha-256 7B:8B:F0:65:5F:78:E2:51:3B:AC:6F:F3:3F:46:1B:35:DC:B8:5F:64:1A:24:C2:43:F0:A1:58:D0:A1:2C:19:08",
  "a=setup:actpass",
  "a=mid:0",
  "a=sendrecv",
  "a=rtcp-mux",
  "a=rtpmap:111 opus/48000/2",
  "a=fmtp:111 minptime=10;useinbandfec=1",
  "a=rtpmap:0 PCMU/8000",
  "a=rtpmap:8 PCMA/8000",
  "a=candidate:1 1 udp 2113937151 192.168.1.20 54321 typ host",
  "",
].join("\r\n");

/** WebRTC browser -> FreeSWITCH: the SDP for FreeSWITCH must be plain RTP without ICE/DTLS. */
async function browserToFreeSwitch(flags) {
  const title = "sdp: browser (DTLS-SRTP/ICE) -> FreeSWITCH is plain RTP";
  const callId = `verify-webrtc-${Date.now()}`;
  try {
    const offer = await ng({
      command: "offer",
      "call-id": callId,
      "from-tag": "a",
      sdp: browserOffer,
      ...toNg(flags.fs, ["external", "internal"]),
    });
    const sdp = offer.sdp ?? "";
    const parsed = parseSdp(sdp);
    const ok =
      offer.result === "ok" &&
      parsed.proto === "RTP/AVP" &&
      !/a=(fingerprint|ice-ufrag|candidate|setup)/.test(sdp) &&
      parsed.ip === "172.28.0.21";
    record(
      title,
      ok,
      `proto=${parsed.proto} ip=${parsed.ip} codecs=${parsed.formats.map((f) => f.name)}`,
    );
    if (!ok) console.log(sdp.replace(/\r?\n/g, "\n      "));
  } finally {
    await ng({ command: "delete", "call-id": callId, "from-tag": "a" }).catch(() => undefined);
  }
}

/** FreeSWITCH -> WebRTC browser: the SDP for the browser needs ICE, DTLS and SAVPF. */
async function freeSwitchToBrowser(flags) {
  const title = "sdp: FreeSWITCH (plain RTP) -> browser gets ICE + DTLS-SRTP";
  const callId = `verify-fs2webrtc-${Date.now()}`;
  try {
    const offer = await ng({
      command: "offer",
      "call-id": callId,
      "from-tag": "a",
      sdp: buildSdp({ ip: "172.28.0.22", port: 40000, codecs: ["opus", "PCMU", "PCMA"] }),
      ...toNg(flags.webrtc, ["internal", "external"]),
    });
    const sdp = offer.sdp ?? "";
    const parsed = parseSdp(sdp);
    const ok =
      offer.result === "ok" &&
      parsed.proto === "UDP/TLS/RTP/SAVPF" &&
      /a=fingerprint/.test(sdp) &&
      /a=ice-ufrag/.test(sdp) &&
      /a=candidate/.test(sdp) &&
      /a=rtcp-mux/.test(sdp);
    record(title, ok, `proto=${parsed.proto} codecs=${parsed.formats.map((f) => f.name)}`);
  } finally {
    await ng({ command: "delete", "call-id": callId, "from-tag": "a" }).catch(() => undefined);
  }
}

async function main() {
  const flags = loadKamailioFlags();
  const ping = await ng({ command: "ping" });
  if (ping.result !== "pong") throw new Error(`unexpected ping answer: ${JSON.stringify(ping)}`);
  console.log("RTPEngine reachable. Flag strings read from kamailio.cfg.tmpl:");
  for (const [key, value] of Object.entries(flags)) console.log(`  ${key.padEnd(6)} ${value}`);
  console.log("");

  const sdpOnly = process.argv.includes("--sdp-only");
  const phoneCodecs = ["PCMU", "PCMA", "G729", "G723", "opus"];

  if (!sdpOnly) {
    // Scenario 1: an external phone calls in. The phone speaks exactly one codec; FreeSWITCH picks
    // one of the codecs it is offered. FreeSWITCH only gets Opus when the phone itself offers it.
    console.log("Scenario 1: SIP phone -> FreeSWITCH (inbound call to the IVR)");
    const offeredToFreeSwitch = {
      PCMU: ["PCMU", "PCMA"],
      PCMA: ["PCMU", "PCMA"],
      G729: ["PCMU", "PCMA"],
      G723: ["PCMU", "PCMA"],
      opus: ["PCMU", "PCMA", "opus"],
    };
    for (const aCodec of phoneCodecs) {
      for (const bPick of offeredToFreeSwitch[aCodec]) {
        await mediaCase({
          title: `inbound  phone ${aCodec.padEnd(4)} <-> FreeSWITCH ${bPick}`,
          offerFlags: flags.fs,
          answerFlags: flags.phone,
          offerDirection: ["external", "internal"],
          aOffer: [aCodec],
          bPick,
          aIp: "10.1.1.1",
        });
      }
    }

    // Scenario 2: FreeSWITCH bridges the call to a desk phone that only knows one codec. FreeSWITCH
    // offers its usual list; RTPEngine adds G.729 and G.723.1 so legacy phones can answer.
    console.log("\nScenario 2: FreeSWITCH -> SIP phone (transfer to an extension)");
    for (const bPick of phoneCodecs) {
      await mediaCase({
        title: `outbound FreeSWITCH <-> phone ${bPick}`,
        offerFlags: flags.phone,
        answerFlags: flags.fs,
        offerDirection: ["internal", "external"],
        aOffer: ["PCMU", "PCMA", "opus"],
        bPick,
        aIp: "172.28.0.22",
      });
    }
    console.log("");
  }

  console.log("Scenario 3: WebRTC <-> plain RTP signalling (SDP structure)");
  await browserToFreeSwitch(flags);
  await freeSwitchToBrowser(flags);

  const failed = results.filter((result) => !result.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  ngClient.close();
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(`verify-codecs failed: ${error.message}`);
  process.exit(1);
});
