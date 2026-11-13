import { expect, test } from "vitest";
import { type Folder, type Mailbox, voicemailStep } from "../src/voicemail.ts";

// An in-memory mailbox with the same oldest-first, cursor-after semantics as Calls/media.
function fakeMailbox(messages: { id: string; folder: Folder | "deleted" }[]) {
  const box: Mailbox = {
    async first(folder, cursor) {
      const start = cursor ? messages.findIndex((m) => m.id === cursor) + 1 : 0;
      const rest = messages.slice(start).filter((m) => m.folder === folder);
      const [message] = rest;
      return message ? { id: message.id, next: rest.length > 1 ? message.id : null } : null;
    },
    count: async (folder) => messages.filter((m) => m.folder === folder).length,
    async save(id) {
      messages.find((m) => m.id === id)!.folder = "saved";
    },
    async remove(id) {
      messages.find((m) => m.id === id)!.folder = "deleted";
    },
  };
  return { box, messages };
}

// Plays the conversation like FreeSWITCH: params from each document are posted back with input.
async function caller(box: Mailbox) {
  let params: Record<string, string> = {};
  let xml = "";
  const send = async (input: Record<string, string> = {}) => {
    xml = await voicemailStep({ ...params, ...input }, box, (id) => `http://media/${id}.wav`);
    params = Object.fromEntries(
      [...(/<params>(.*?)<\/params>/s.exec(xml)?.[1] ?? "").matchAll(/<(\w+)>([^<]*)<\/\1>/g)].map(
        ([, key = "", value = ""]) => [key, value],
      ),
    );
    return xml;
  };
  await send();
  return {
    send,
    get xml() {
      return xml;
    },
    get playing() {
      return /http:\/\/media\/(\w+)\.wav/.exec(xml)?.[1] ?? null;
    },
  };
}

test("the main menu announces new messages and 1 plays them oldest first", async () => {
  const { box } = fakeMailbox([
    { id: "a", folder: "new" },
    { id: "b", folder: "new" },
    { id: "c", folder: "saved" },
  ]);
  const call = await caller(box);
  expect(call.xml).toContain("vm-you_have.wav!digits/2.wav!voicemail/vm-new");
  await call.send({ menu: "1" });
  expect(call.playing).toBe("a");
});

test("during playback 1 restarts, 2 saves, 3 deletes, and ## skips unchanged", async () => {
  const { box, messages } = fakeMailbox([
    { id: "a", folder: "new" },
    { id: "b", folder: "new" },
    { id: "c", folder: "new" },
  ]);
  const call = await caller(box);
  await call.send({ menu: "1" });
  await call.send({ during: "1" });
  expect(call.playing).toBe("a");
  await call.send({ during: "##" });
  expect(call.playing).toBe("b");
  await call.send({ during: "2" });
  expect(call.playing).toBe("c");
  await call.send({ during: "3" });
  expect(messages.map((m) => m.folder)).toEqual(["new", "saved", "deleted"]);
  // The last message leads back to the main menu, which now counts one new message.
  expect(call.playing).toBeNull();
  expect(await call.send()).toContain("vm-goodbye");
});

test("after playback 1 replays, 2 saves, 3 deletes, and # skips unchanged", async () => {
  const { box, messages } = fakeMailbox([
    { id: "a", folder: "saved" },
    { id: "b", folder: "saved" },
    { id: "c", folder: "saved" },
  ]);
  const call = await caller(box);
  await call.send({ menu: "31" });
  await call.send({ after: "1" });
  expect(call.playing).toBe("a");
  await call.send({ after: "#" });
  expect(call.playing).toBe("b");
  await call.send({ after: "3" });
  expect(call.playing).toBe("c");
  await call.send({ after: "2" });
  expect(messages.map((m) => m.folder)).toEqual(["saved", "deleted", "saved"]);
  expect(call.playing).toBeNull();
});

test("an empty folder says there are no more messages and returns to the menu", async () => {
  const { box } = fakeMailbox([]);
  const call = await caller(box);
  const xml = await call.send({ menu: "1" });
  expect(xml).toContain("vm-no_more_messages");
  expect(xml).toContain('name="menu"');
});

test("each document collects one input, and silence after the after-message menu hangs up", async () => {
  const { box } = fakeMailbox([{ id: "a", folder: "new" }]);
  const call = await caller(box);
  const during = await call.send({ menu: "1" });
  // A lone # is not a key during playback, and the after-message menu waits for its own request.
  expect(during).toMatch(
    /name="during"[^>]*><bind>1<\/bind><bind>2<\/bind><bind>3<\/bind><bind>##<\/bind>/,
  );
  expect(during).not.toContain('name="after"');
  expect(await call.send()).toContain('name="after"');
  expect(await call.send()).toContain("<hangup");
});
