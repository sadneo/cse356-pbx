/**
 * Minimal client for the RTPEngine "ng" control protocol (bencode over UDP).
 *
 * Shared by the codec verification script and the SIP end-to-end tests. Only what those scripts
 * need is implemented: encoding, decoding and a request/response helper.
 */
import dgram from "node:dgram";

/** Encodes numbers, strings, arrays and plain objects as bencode. */
export function bencode(value) {
  if (typeof value === "number") return Buffer.from(`i${value}e`);
  if (typeof value === "string") {
    const bytes = Buffer.from(value);
    return Buffer.concat([Buffer.from(`${bytes.length}:`), bytes]);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([Buffer.from("l"), ...value.map(bencode), Buffer.from("e")]);
  }
  const keys = Object.keys(value).sort();
  return Buffer.concat([
    Buffer.from("d"),
    ...keys.flatMap((key) => [bencode(key), bencode(value[key])]),
    Buffer.from("e"),
  ]);
}

/** Decodes a bencoded buffer into numbers, strings, arrays and objects. */
export function bdecode(buffer) {
  let pos = 0;
  function readValue() {
    const marker = String.fromCharCode(buffer[pos]);
    if (marker === "i") {
      const end = buffer.indexOf(0x65, pos);
      const number = Number(buffer.subarray(pos + 1, end).toString());
      pos = end + 1;
      return number;
    }
    if (marker === "l") {
      pos += 1;
      const list = [];
      while (buffer[pos] !== 0x65) list.push(readValue());
      pos += 1;
      return list;
    }
    if (marker === "d") {
      pos += 1;
      const dict = {};
      while (buffer[pos] !== 0x65) {
        const key = readValue();
        dict[key] = readValue();
      }
      pos += 1;
      return dict;
    }
    const colon = buffer.indexOf(0x3a, pos);
    const length = Number(buffer.subarray(pos, colon).toString());
    const text = buffer.subarray(colon + 1, colon + 1 + length).toString();
    pos = colon + 1 + length;
    return text;
  }
  return readValue();
}

/**
 * Opens a UDP socket towards RTPEngine's ng port.
 *
 * @param {{ port: number, host?: string, timeoutMs?: number }} options
 * @returns {{ request: (dictionary: object) => Promise<any>, close: () => void }}
 */
export function createNgClient({ port, host = "127.0.0.1", timeoutMs = 5000 }) {
  const socket = dgram.createSocket("udp4");
  let counter = 0;

  /** Sends one ng command and resolves with the decoded response dictionary. */
  function request(dictionary) {
    return new Promise((resolve, reject) => {
      const cookie = `v${process.pid}-${Date.now()}-${counter++}`;
      const timer = setTimeout(
        () => reject(new Error(`RTPEngine did not answer on ${host}:${port} (is the stack up?)`)),
        timeoutMs,
      );
      socket.once("message", (message) => {
        clearTimeout(timer);
        const text = message.toString("latin1");
        resolve(bdecode(Buffer.from(text.slice(text.indexOf(" ") + 1), "latin1")));
      });
      socket.send(Buffer.concat([Buffer.from(`${cookie} `), bencode(dictionary)]), port, host);
    });
  }

  return { request, close: () => socket.close() };
}
