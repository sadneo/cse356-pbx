import {
  Inviter,
  Registerer,
  SessionState,
  UserAgent,
  type Web,
  type Invitation,
  type Session,
} from "sip.js";
import { createORPCClient, type InferClientOutputs } from "@orpc/client";
import type { ContractRouterClient } from "@orpc/contract";
import type { JsonifiedClient } from "@orpc/openapi-client";
import { OpenAPILink } from "@orpc/openapi-client/fetch";
import { publicApi } from "@pbx/contracts/api";

const element = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const message = (value: string) => {
  element("message").textContent = value;
};
const report = (error: unknown) =>
  message(error instanceof Error ? error.message : "Operation failed");

const api: JsonifiedClient<ContractRouterClient<typeof publicApi>> = createORPCClient(
  new OpenAPILink(publicApi, {
    url: "/api/v1",
    fetch: (request, init) =>
      fetch(request, { ...init, credentials: "same-origin", cache: "no-store" }),
  }),
);

function form(id: string, submit: (field: (name: string) => string) => Promise<void>) {
  element<HTMLFormElement>(id).addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    const field = (name: string): string => {
      const value = data.get(name);
      if (typeof value !== "string") throw new Error(`Missing form field: ${name}`);
      return value;
    };
    void submit(field).catch(report);
  });
}

function list(id: string, values: string[]) {
  element(id).replaceChildren(
    ...values.map((text) => {
      const li = document.createElement("li");
      li.textContent = text;
      return li;
    }),
  );
}

type Bootstrap = InferClientOutputs<typeof api>["softphone"];
let bootstrap: Bootstrap | undefined;
let agent: UserAgent | undefined;
let registerer: Registerer | undefined;
let current: Session | undefined;
let consultation: Session | undefined;
let held = false;

function phoneStatus(text: string) {
  element("phone-status").textContent = text;
}

function attach(session: Session, secondary = false) {
  if (secondary) consultation = session;
  else current = session;
  session.stateChange.addListener((state) => {
    if (state === SessionState.Established) {
      element("incoming").hidden = true;
      const handler = session.sessionDescriptionHandler as Web.SessionDescriptionHandler;
      const stream = new MediaStream();
      for (const receiver of handler.peerConnection?.getReceivers() ?? [])
        if (receiver.track) stream.addTrack(receiver.track);
      const audio = element<HTMLAudioElement>("remote-audio");
      audio.srcObject = stream;
      void audio.play().catch(report);
      phoneStatus("In call");
    }
    if (state === SessionState.Terminated) {
      if (current === session) {
        current = undefined;
        held = false;
      }
      if (consultation === session) consultation = undefined;
      element("incoming").hidden = true;
      if (!current && !consultation) {
        element<HTMLAudioElement>("remote-audio").srcObject = null;
        phoneStatus("Ready");
      }
      void loadCalls().catch(report);
    }
  });
}

function destination() {
  if (!bootstrap) throw new Error("No extension assigned");
  const value = element<HTMLInputElement>("phone-number").value.trim();
  if (!/^[+*#0-9a-zA-Z_.-]+$/.test(value)) throw new Error("Enter a valid destination");
  const uri = UserAgent.makeURI(`sip:${value}@${bootstrap.realm}`);
  if (!uri) throw new Error("Invalid destination");
  return uri;
}

async function disconnect() {
  await registerer?.unregister().catch(() => undefined);
  await agent?.stop().catch(() => undefined);
  registerer = undefined;
  agent = undefined;
  bootstrap = undefined;
  current = undefined;
  consultation = undefined;
  element<HTMLAudioElement>("remote-audio").srcObject = null;
}

async function loadPhone() {
  await disconnect();
  let settings: Bootstrap;
  try {
    settings = await api.softphone({});
  } catch {
    phoneStatus("No enabled extension assigned.");
    return;
  }
  bootstrap = settings;
  element<HTMLSelectElement>("phone-extension").replaceChildren(
    new Option(`${settings.number} — ${settings.displayName}`, settings.extensionId),
  );
  const uri = UserAgent.makeURI(`sip:${settings.sipUsername}@${settings.realm}`)!;
  agent = new UserAgent({
    uri,
    authorizationUsername: settings.sipUsername,
    authorizationHa1: settings.authorizationHa1,
    displayName: settings.displayName,
    transportOptions: { server: settings.wsUrl },
    logConfiguration: false,
    logBuiltinEnabled: false,
    sessionDescriptionHandlerFactoryOptions: { constraints: { audio: true, video: false } },
    delegate: {
      onInvite(invitation) {
        if (current) {
          void invitation.reject({ statusCode: 486 });
          return;
        }
        attach(invitation);
        element("incoming").hidden = false;
        phoneStatus("Incoming call");
      },
    },
  });
  await agent.start();
  registerer = new Registerer(agent);
  await registerer.register();
  phoneStatus("Registration requested");
}

async function loadCalls(q = "") {
  const result = await api.calls.list({ q });
  list(
    "calls",
    result.items.map(
      (call: {
        caller: string;
        callee: string;
        outcome: string;
        endedAt: string;
        answeredSeconds: number;
      }) =>
        `${new Date(call.endedAt).toLocaleString()} ${call.caller} → ${call.callee}: ${call.outcome}, ${call.answeredSeconds}s`,
    ),
  );
}

async function loadDashboard(refreshPhone = true) {
  const who = await api.auth.me({});
  element("authentication").hidden = true;
  element("dashboard").hidden = false;
  element("identity").textContent = `${who.name} (${who.role})`;
  element("administration").hidden = who.role !== "admin";
  const extensions = await api.extensions.list({});
  list(
    "extensions",
    extensions.map(
      (e: { number: string; displayName: string; enabled: boolean }) =>
        `${e.number} — ${e.displayName}${e.enabled ? "" : " (disabled)"}`,
    ),
  );
  if (who.role === "admin") {
    const members = await api.users.list({});
    list(
      "members",
      members.map((u: { name: string; email: string }) => `${u.name} (${u.email})`),
    );
    element<HTMLSelectElement>("assignment").replaceChildren(
      new Option("Unassigned", ""),
      ...members.map((u: { id: string; name: string }) => new Option(u.name, u.id)),
    );
  }
  await loadCalls();
  if (refreshPhone)
    void loadPhone().catch((error) =>
      phoneStatus(
        `SIP not connected: ${error instanceof Error ? error.message : "connection failed"}`,
      ),
    );
}

form("login", async (field) => {
  await api.auth.login({ email: field("email"), password: field("password") });
  message("");
  await loadDashboard();
});
form("signup", async (field) => {
  await api.auth.signup({
    businessName: field("businessName"),
    name: field("name"),
    timezone: field("timezone"),
    email: field("email"),
    password: field("password"),
  });
  message("");
  await loadDashboard();
});
form("create-member", async (field) => {
  await api.users.create({
    name: field("name"),
    email: field("email"),
    password: field("password"),
  });
  message("Member created.");
  await loadDashboard(false);
});
form("create-extension", async (field) => {
  const result = await api.extensions.create({
    number: field("number"),
    displayName: field("displayName"),
    assignedUserId: field("assignedUserId") || null,
  });
  element("credentials").hidden = false;
  element("credentials").textContent =
    `Save this password now; it will not be returned again.\nUsername: ${result.sipUsername}\nPassword: ${result.sipPassword}\nDomain: ${result.realm}`;
  message("Extension created. Runtime provisioning is asynchronous.");
  await loadDashboard();
});
form("search-calls", async (field) => loadCalls(field("q")));
element("logout").onclick = () =>
  void (async () => {
    await disconnect();
    await api.auth.logout({});
    element("dashboard").hidden = true;
    element("authentication").hidden = false;
    element("credentials").textContent = "";
    element("credentials").hidden = true;
  })().catch(report);

function button(id: string, work: () => Promise<unknown>) {
  element(id).onclick = () => void work().catch(report);
}
button("call", async () => {
  if (!agent || current) throw new Error("Phone unavailable or already in a call");
  const call = new Inviter(agent, destination());
  attach(call);
  await call.invite();
});
button("answer", async () => {
  if (!current || current.state !== SessionState.Initial) throw new Error("No incoming call");
  await (current as Invitation).accept();
});
button("hangup", async () => {
  for (const call of [consultation, current]) {
    if (!call) continue;
    if (call.state === SessionState.Established) await call.bye();
    else if (call instanceof Inviter) await call.cancel();
    else await (call as Invitation).reject();
  }
});
async function hold(value: boolean) {
  if (!current || current.state !== SessionState.Established) throw new Error("No active call");
  const options: Web.SessionDescriptionHandlerOptions = { hold: value };
  await current.invite({ sessionDescriptionHandlerOptions: options });
  held = value;
  phoneStatus(held ? "On hold" : "In call");
}
button("hold", () => hold(!held));
button("blind", async () => {
  if (!current) throw new Error("No active call");
  await current.refer(destination());
});
button("attended", async () => {
  if (!agent || !current || consultation) throw new Error("Transfer unavailable");
  const target = destination();
  await hold(true);
  const call = new Inviter(agent, target);
  attach(call, true);
  await call.invite();
});
button("complete", async () => {
  if (!current || consultation?.state !== SessionState.Established)
    throw new Error("Consultation call not answered");
  await current.refer(consultation);
});
for (const digit of "123456789*0#") {
  const button = document.createElement("button");
  button.textContent = digit;
  button.dataset.testid = `softphone-dtmf-${digit === "*" ? "star" : digit === "#" ? "hash" : digit}`;
  button.onclick = () => {
    const call = consultation?.state === SessionState.Established ? consultation : current;
    if (call?.state === SessionState.Established)
      void call
        .info({
          requestOptions: {
            body: {
              contentDisposition: "render",
              contentType: "application/dtmf-relay",
              content: `Signal=${digit}\r\nDuration=160`,
            },
          },
        })
        .catch(report);
  };
  element("dtmf").append(button);
}

void api.auth
  .me({})
  .then(() => loadDashboard())
  .catch(() => undefined);
