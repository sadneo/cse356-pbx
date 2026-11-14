import {
  Invitation,
  Inviter,
  Registerer,
  RegistererState,
  SessionState,
  SIPExtension,
  UserAgent,
  Web,
  type Notification,
  type Referral,
  type Session,
} from "sip.js";
import { ORPCError } from "@orpc/client";
import { api } from "./api.ts";

export interface PhoneState {
  status: string;
  extension: { id: string; number: string; displayName: string } | undefined;
  registered: boolean;
  incoming: boolean;
  active: boolean;
  established: boolean;
  held: boolean;
  canComplete: boolean;
}

export const initialPhoneState: PhoneState = {
  status: "Connecting...",
  extension: undefined,
  registered: false,
  incoming: false,
  active: false,
  established: false,
  held: false,
  canComplete: false,
};

// Owns SIP transport/media independently of routes and server-data caches.
export class Phone {
  private readonly abort = new AbortController();
  private disposed = false;
  private agent: UserAgent | undefined;
  private current: Session | undefined;
  private consultation: Session | undefined;
  private realm: string | undefined;
  private state = { ...initialPhoneState };
  private stopping: Promise<void> | undefined;

  constructor(
    private readonly audio: HTMLAudioElement,
    private readonly changed: (state: PhoneState) => void,
    private readonly callEnded: () => void,
  ) {}

  private update(change: Partial<PhoneState>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...change };
    this.changed(this.state);
  }

  async start() {
    // React StrictMode's trial mount is disposed before it can perform I/O.
    await Promise.resolve();
    if (this.disposed) return;
    try {
      const settings = await api.softphone({}, { signal: this.abort.signal });
      if (this.disposed) return;
      const uri = UserAgent.makeURI(`sip:${settings.sipUsername}@${settings.realm}`);
      if (!uri) throw new Error("Invalid SIP address");
      this.realm = settings.realm;
      this.update({
        extension: {
          id: settings.extensionId,
          number: settings.number,
          displayName: settings.displayName,
        },
      });
      const agent = new UserAgent({
        uri,
        authorizationUsername: settings.sipUsername,
        authorizationHa1: settings.authorizationHa1,
        displayName: settings.displayName,
        transportOptions: { server: settings.wsUrl },
        logConfiguration: false,
        // An attended transfer replaces the consultation call with the transferred one.
        sipExtensionReplaces: SIPExtension.Supported,
        logBuiltinEnabled: false,
        sessionDescriptionHandlerFactoryOptions: { constraints: { audio: true, video: false } },
        delegate: {
          onInvite: (invitation) => {
            // SIP.js has already matched a Replaces header to one of this phone's calls.
            const replacing = invitation.request.hasHeader("replaces");
            if (this.disposed || (this.current && !replacing)) {
              void invitation.reject({ statusCode: 486 }).catch(() => undefined);
              return;
            }
            this.attach(invitation);
            if (replacing) {
              // The transferred caller takes over a call this phone already answered.
              void invitation.accept().catch(() => undefined);
              return;
            }
            this.update({ incoming: true, status: "Incoming call" });
          },
          onDisconnect: () =>
            this.update({ registered: false, status: "SIP disconnected. Reconnect to try again." }),
        },
      });
      this.agent = agent;
      await agent.start();
      if (this.disposed) return;
      const registerer = new Registerer(agent);
      registerer.stateChange.addListener((state) => {
        if (state === RegistererState.Registered)
          this.update({ registered: true, status: "Registered" });
        if (state === RegistererState.Unregistered)
          this.update({ registered: false, status: "Not registered" });
      });
      this.update({ status: "Registering..." });
      await registerer.register();
    } catch (error) {
      if (this.disposed) return;
      await this.agent?.stop().catch(() => undefined);
      this.agent = undefined;
      this.update({
        registered: false,
        status:
          error instanceof ORPCError && error.status === 404
            ? "No enabled extension assigned."
            : `SIP not connected: ${error instanceof Error ? error.message : "connection failed"}`,
      });
    }
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.disposed = true;
    this.abort.abort();
    const agent = this.agent;
    this.agent = undefined;
    this.realm = undefined;
    this.current = undefined;
    this.consultation = undefined;
    this.audio.srcObject = null;
    // SIP.js disposes sessions, unregisters, and disconnects even during startup.
    this.stopping = agent?.stop().catch(() => undefined) ?? Promise.resolve();
    return this.stopping;
  }

  private attach(session: Session, secondary = false) {
    if (secondary) this.consultation = session;
    else this.current = session;
    session.delegate = {
      onRefer: (referral) =>
        void this.follow(session, referral).catch((error: unknown) =>
          this.update({
            status: `Transfer failed: ${error instanceof Error ? error.message : "call failed"}`,
          }),
        ),
    };
    this.update({ active: true });
    session.stateChange.addListener((state) => {
      if (this.disposed) return;
      if (state === SessionState.Established) {
        const handler = session.sessionDescriptionHandler;
        if (handler instanceof Web.SessionDescriptionHandler) {
          const stream = new MediaStream();
          for (const receiver of handler.peerConnection?.getReceivers() ?? [])
            if (receiver.track) stream.addTrack(receiver.track);
          this.audio.srcObject = stream;
          void this.audio
            .play()
            .catch(() => this.update({ status: "Allow audio playback to hear the call" }));
        }
        this.update({
          incoming: false,
          established: true,
          canComplete: this.consultation?.state === SessionState.Established,
          status: "In call",
        });
      }
      if (state === SessionState.Terminated) {
        if (this.current === session) {
          this.current = undefined;
          this.update({ held: false });
        }
        if (this.consultation === session) this.consultation = undefined;
        const active = Boolean(this.current || this.consultation);
        if (!active) this.audio.srcObject = null;
        this.update({
          active,
          incoming: false,
          established: this.current?.state === SessionState.Established,
          canComplete: false,
          status: active ? "In call" : this.state.registered ? "Registered" : "Not registered",
        });
        this.callEnded();
      }
    });
  }

  private destination(value: string) {
    if (this.disposed || !this.agent || !this.realm) throw new Error("Phone unavailable");
    if (!/^[+*#0-9a-zA-Z_.-]+$/.test(value.trim())) throw new Error("Enter a valid destination");
    const uri = UserAgent.makeURI(`sip:${value.trim()}@${this.realm}`);
    if (!uri) throw new Error("Invalid destination");
    return uri;
  }

  async call(value: string) {
    const uri = this.destination(value);
    if (!this.agent || this.current || !this.state.registered)
      throw new Error("Phone unavailable or already in a call");
    const call = new Inviter(this.agent, uri);
    this.attach(call);
    await call.invite();
  }

  async answer() {
    if (!(this.current instanceof Invitation) || this.current.state !== SessionState.Initial)
      throw new Error("No incoming call");
    await this.current.accept();
  }

  async hangup() {
    for (const call of [this.consultation, this.current]) {
      if (call?.state === SessionState.Established) await call.bye();
      else if (call instanceof Inviter && call.state !== SessionState.Terminated)
        await call.cancel();
      else if (call instanceof Invitation && call.state === SessionState.Initial)
        await call.reject();
    }
  }

  async hold(value = !this.state.held) {
    if (!this.current || this.current.state !== SessionState.Established)
      throw new Error("No active call");
    const options: Web.SessionDescriptionHandlerOptions = { hold: value };
    await this.current.invite({ sessionDescriptionHandlerOptions: options });
    this.update({ held: value, status: value ? "On hold" : "In call" });
  }

  /** Being transferred: call the target, then leave the transferor. */
  private async follow(session: Session, referral: Referral) {
    await referral.accept();
    const call = referral.makeInviter();
    this.attach(call);
    await call.invite();
    if (session.state === SessionState.Established) await session.bye();
  }

  /** Hangs up `calls` once the transferee reports its new call answered. */
  private transferred(calls: (Session | undefined)[]) {
    return (notification: Notification) => {
      notification.accept();
      if (!/^SIP\/2\.0 2\d\d/.test(notification.request.body)) return;
      for (const call of calls)
        if (call?.state === SessionState.Established) void call.bye().catch(() => undefined);
    };
  }

  async transfer(value: string) {
    if (!this.current) throw new Error("No active call");
    await this.current.refer(this.destination(value), {
      onNotify: this.transferred([this.current]),
    });
  }

  async consult(value: string) {
    const uri = this.destination(value);
    if (!this.agent || !this.current || this.consultation) throw new Error("Transfer unavailable");
    await this.hold(true);
    const call = new Inviter(this.agent, uri);
    this.attach(call, true);
    try {
      await call.invite();
    } catch (error) {
      this.consultation = undefined;
      await this.hold(false);
      throw error;
    }
  }

  async complete() {
    if (!this.current || this.consultation?.state !== SessionState.Established)
      throw new Error("Consultation call not answered");
    await this.current.refer(this.consultation, {
      onNotify: this.transferred([this.current, this.consultation]),
    });
  }

  async dtmf(digit: string) {
    const call =
      this.consultation?.state === SessionState.Established ? this.consultation : this.current;
    if (call?.state !== SessionState.Established) throw new Error("No active call");
    const handler = call.sessionDescriptionHandler;
    if (handler instanceof Web.SessionDescriptionHandler) {
      const pending = handler.peerConnection?.getSenders()[0]?.dtmf?.toneBuffer ?? "";
      if (handler.sendDtmf(pending + digit, { duration: 160, interToneGap: 70 })) return;
    }
    await call.info({
      requestOptions: {
        body: {
          contentDisposition: "render",
          contentType: "application/dtmf-relay",
          content: `Signal=${digit}\r\nDuration=160`,
        },
      },
    });
  }
}
