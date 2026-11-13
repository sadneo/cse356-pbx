// The *98 voicemail conversation, run by FreeSWITCH's mod_httapi. Each request carries the state
// that the previous document stored in <params>, plus the digits collected by one of its
// playbacks. Keys follow Cisco Unity Connection (doc/requirements/PROJECT.md, Voicemail).
import { counted, escapeXml, fileString } from "./xml.ts";

export type Folder = "new" | "saved";

/** Calls/media's view of one mailbox, oldest message first. */
export interface Mailbox {
  /** The first message at or after `cursor`, and the cursor just past it (null when last). */
  first(folder: Folder, cursor: string | null): Promise<{ id: string; next: string | null } | null>;
  count(folder: Folder): Promise<number>;
  save(id: string): Promise<void>;
  remove(id: string): Promise<void>;
}

const vm = (name: string) => `voicemail/vm-${name}.wav`;
const digit = (key: string) => `digits/${key === "#" ? "pound" : key}.wav`;
const files = (...names: string[]) => fileString(names);
const press = (prompt: string, ...keys: string[]) => [vm(prompt), vm("press"), ...keys.map(digit)];

const mainMenu = [
  ...press("listen_new", "1"),
  ...press("listen_saved", "3"),
  vm("followed_by"),
  digit("1"),
];
const afterMenu = files(
  ...press("listen_to_recording_again", "1"),
  ...press("save_message", "2"),
  ...press("delete_message", "3"),
  ...press("play_next_message", "#"),
);

// httapi runs every work tag of a document even after one collects a key, so each document has
// exactly one input step: the menu, the message ("message"), or the after-message menu ("after").
interface State {
  phase: "menu" | "message" | "after";
  folder: Folder;
  messageId: string;
  next: string;
}

function document(state: Partial<State>, work: string[]) {
  const params = Object.entries(state)
    .map(([key, value]) => `<${key}>${escapeXml(value)}</${key}>`)
    .join("");
  return `<?xml version="1.0"?>
<document type="xml/freeswitch-httapi"><params>${params}</params><work>
${work.join("\n")}
</work></document>`;
}

const playback = (file: string, attributes: Record<string, string> = {}, binds: string[] = []) =>
  `<playback file="${escapeXml(file)}"${Object.entries(attributes)
    .map(([key, value]) => ` ${key}="${escapeXml(value)}"`)
    .join("")}>${binds.map((bind) => `<bind>${escapeXml(bind)}</bind>`).join("")}</playback>`;
const goodbye = [playback(vm("goodbye")), `<hangup cause="NORMAL_CLEARING"/>`];

/** `intro` plays first; keys work from the first prompt on. */
async function menu(box: Mailbox, intro: string[] = []) {
  const count = await box.count("new");
  const prompts = files(
    ...intro,
    vm("you_have"),
    ...counted(count),
    vm("new"),
    vm(count === 1 ? "message" : "messages"),
    ...mainMenu,
  );
  return document({ phase: "menu", folder: "new", messageId: "", next: "" }, [
    // Unanswered menus replay three times, then the next request has no input and hangs up.
    playback(prompts, { name: "menu", loops: "3", "digit-timeout": "3000" }, ["1", "31"]),
  ]);
}

async function open(
  box: Mailbox,
  folder: Folder,
  cursor: string | null,
  media: (id: string) => string,
) {
  const message = await box.first(folder, cursor);
  if (!message) return menu(box, [vm("no_more_messages")]);
  return play({ phase: "message", folder, messageId: message.id, next: message.next ?? "" }, media);
}

const play = (state: State, media: (id: string) => string) =>
  document({ ...state, phase: "message" }, [
    // `##` needs both presses within the digit timeout, so a lone `#` never skips a message.
    playback(media(state.messageId), { name: "during", "input-timeout": "500" }, [
      "1",
      "2",
      "3",
      "##",
    ]),
  ]);
const after = (state: State) =>
  document({ ...state, phase: "after" }, [
    playback(afterMenu, { name: "after", loops: "3", "digit-timeout": "3000" }, [
      "1",
      "2",
      "3",
      "#",
    ]),
  ]);

/**
 * Returns the next httapi document for a request. `params` holds the form fields FreeSWITCH
 * posted: the stored state plus at most one of `menu`, `during`, or `after`.
 */
export async function voicemailStep(
  params: Record<string, string>,
  box: Mailbox,
  media: (messageId: string) => string,
): Promise<string> {
  if (params.exiting === "true") return document({}, []);
  const folder: Folder = params.folder === "saved" ? "saved" : "new";
  if ((params.phase === "message" || params.phase === "after") && params.messageId) {
    const state: State = {
      phase: params.phase,
      folder,
      messageId: params.messageId,
      next: params.next ?? "",
    };
    const key = params.during ?? params.after;
    const next = () => (state.next ? open(box, folder, state.next, media) : menuAfterLast());
    const menuAfterLast = () => menu(box, [vm("no_more_messages")]);
    if (key === "1") return play(state, media);
    if (key === "2") {
      await box.save(state.messageId);
      return next();
    }
    if (key === "3") {
      await box.remove(state.messageId);
      return next();
    }
    if (key === "##" || key === "#") return next();
    // A message that plays to the end leads to the after-message menu; silence there hangs up.
    return state.phase === "message" ? after(state) : document({}, goodbye);
  }
  if (params.menu === "1") return open(box, "new", null, media);
  if (params.menu === "31") return open(box, "saved", null, media);
  if (params.phase === "menu") return document({}, goodbye);
  return menu(box);
}
