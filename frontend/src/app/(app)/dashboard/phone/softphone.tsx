'use client';

import type { Session } from 'sip.js';
import type { Web } from 'sip.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { buttonClass, inputClass, selectClass } from '@/components/ui';

type SessionManager = Web.SessionManager;

export interface SoftphoneExtension {
  number: string;
  displayName: string;
  sipUsername: string;
}

export interface SoftphoneProps {
  /** WebSocket URL of the SIP edge (Kamailio), for example ws://localhost:8080 or wss://sip.example.com:8443. */
  wsUrl: string;
  sipDomain: string;
  /** Optional STUN server; without one only local network candidates are used. */
  stunUrl?: string;
  extensions: SoftphoneExtension[];
  /** Business numbers offered as quick dial targets. */
  numbers: string[];
}

type Phase = 'offline' | 'connecting' | 'registered' | 'calling' | 'ringing' | 'in-call';

const PAD = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'] as const;

function dtmfTestId(digit: string): string {
  if (digit === '*') return 'softphone-dtmf-star';
  if (digit === '#') return 'softphone-dtmf-hash';
  return `softphone-dtmf-${digit}`;
}

/**
 * A tone that stands in for the microphone when there is none (servers, CI, headless browsers).
 * It is quiet, so it is not annoying when the other side plays it back.
 */
function createToneStream(): MediaStream {
  const context = new AudioContext();
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  const destination = context.createMediaStreamDestination();
  oscillator.frequency.value = 440;
  gain.gain.value = 0.05;
  oscillator.connect(gain).connect(destination);
  oscillator.start();
  return destination.stream;
}

/**
 * Browser phone: registers an extension over SIP/WebSocket (WebRTC media through RTPEngine),
 * dials, answers, holds, and transfers. Required data-testids live on this page after login.
 *
 * The password is only kept in memory while the page is open.
 */
export function Softphone(props: SoftphoneProps) {
  const [extension, setExtension] = useState(props.extensions[0]?.number ?? '');
  const [password, setPassword] = useState('');
  const [useTone, setUseTone] = useState(false);
  const [destination, setDestination] = useState(props.numbers[0] ?? '');
  const [phase, setPhase] = useState<Phase>('offline');
  const [held, setHeld] = useState(false);
  const [consulting, setConsulting] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const managerRef = useRef<SessionManager | null>(null);
  const primaryRef = useRef<Session | null>(null);
  const consultRef = useRef<Session | null>(null);
  const audioRef = useRef<HTMLAudioElement>(null);

  const selected = props.extensions.find((entry) => entry.number === extension);
  const sipUsername = selected?.sipUsername ?? extension;

  const addLog = useCallback((line: string) => {
    const time = new Date().toLocaleTimeString('en-GB');
    setLog((current) => [`${time} ${line}`, ...current].slice(0, 40));
  }, []);

  const teardown = useCallback(async () => {
    const manager = managerRef.current;
    managerRef.current = null;
    primaryRef.current = null;
    consultRef.current = null;
    setHeld(false);
    setConsulting(false);
    if (!manager) return;
    try {
      await manager.unregister();
    } catch {
      // Already unregistered or the socket is gone.
    }
    try {
      await manager.disconnect();
    } catch {
      // Same as above.
    }
  }, []);

  useEffect(() => () => void teardown(), [teardown]);

  function sipTarget(number: string): string {
    return `sip:${number.trim()}@${props.sipDomain}`;
  }

  async function register(): Promise<void> {
    setError(null);
    if (!extension || !password) {
      setError('Choose an extension and enter its SIP password.');
      return;
    }
    setPhase('connecting');
    try {
      const { Web, UserAgent } = await import('sip.js');
      const aor = `sip:${sipUsername}@${props.sipDomain}`;
      if (!UserAgent.makeURI(aor)) throw new Error(`"${aor}" is not a valid SIP address`);

      const manager = new Web.SessionManager(props.wsUrl, {
        aor,
        maxSimultaneousSessions: 2,
        media: { remote: { audio: audioRef.current ?? undefined } },
        userAgentOptions: {
          authorizationUsername: sipUsername,
          authorizationPassword: password,
          displayName: selected?.displayName ?? `Extension ${extension}`,
          logLevel: 'warn',
          sessionDescriptionHandlerFactory: Web.defaultSessionDescriptionHandlerFactory(
            useTone ? async () => createToneStream() : undefined,
          ),
          sessionDescriptionHandlerFactoryOptions: {
            peerConnectionConfiguration: {
              iceServers: props.stunUrl ? [{ urls: props.stunUrl }] : [],
            },
            iceGatheringTimeout: 2000,
          },
        },
        delegate: {
          onServerConnect: () => addLog('Connected to the SIP server'),
          onServerDisconnect: () => {
            addLog('Disconnected from the SIP server');
            setPhase('offline');
          },
          onRegistered: () => {
            addLog(`Registered as ${extension} (${sipUsername})`);
            setPhase('registered');
          },
          onUnregistered: () => addLog('Unregistered'),
          onCallCreated: (session) => {
            if (!primaryRef.current) primaryRef.current = session;
            else if (!consultRef.current) consultRef.current = session;
          },
          onCallReceived: (session) => {
            if (primaryRef.current && primaryRef.current !== session) {
              addLog('Busy: declining a second incoming call');
              void manager.decline(session);
              return;
            }
            primaryRef.current = session;
            addLog('Incoming call');
            setPhase('ringing');
          },
          onCallAnswered: (session) => {
            addLog('Call answered');
            if (session === consultRef.current) setConsulting(true);
            else setPhase('in-call');
          },
          onCallHangup: (session) => {
            addLog('Call ended');
            if (session === consultRef.current) {
              consultRef.current = null;
              setConsulting(false);
              return;
            }
            if (session === primaryRef.current) {
              primaryRef.current = null;
              consultRef.current = null;
              setHeld(false);
              setConsulting(false);
              setPhase(managerRef.current ? 'registered' : 'offline');
            }
          },
          onCallHold: (_session, isHeld) => {
            setHeld(isHeld);
            addLog(isHeld ? 'On hold' : 'Off hold');
          },
        },
      });
      managerRef.current = manager;
      await manager.connect();
      await manager.register();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(`Could not register: ${message}`);
      addLog(`Registration failed: ${message}`);
      await teardown();
      setPhase('offline');
    }
  }

  async function call(): Promise<void> {
    setError(null);
    const manager = managerRef.current;
    if (!manager || !destination.trim()) return;
    try {
      const { UserAgent } = await import('sip.js');
      const target = UserAgent.makeURI(sipTarget(destination));
      if (!target) throw new Error('That number cannot be dialled');
      addLog(`Dialling ${destination.trim()}`);
      setPhase('calling');
      await manager.call(target.toString());
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(`Call failed: ${message}`);
      addLog(`Call failed: ${message}`);
      setPhase('registered');
    }
  }

  async function answer(): Promise<void> {
    const manager = managerRef.current;
    const session = primaryRef.current;
    if (!manager || !session) return;
    try {
      await manager.answer(session);
    } catch (cause) {
      addLog(`Answer failed: ${cause instanceof Error ? cause.message : String(cause)}`);
      setPhase('registered');
    }
  }

  async function hangUp(): Promise<void> {
    const manager = managerRef.current;
    const consult = consultRef.current;
    const primary = primaryRef.current;
    try {
      if (manager && consult) await manager.hangup(consult);
      else if (manager && primary) await manager.hangup(primary);
    } catch (cause) {
      addLog(`Hang up failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  async function toggleHold(): Promise<void> {
    const manager = managerRef.current;
    const session = primaryRef.current;
    if (!manager || !session) return;
    try {
      if (manager.isHeld(session)) await manager.unhold(session);
      else await manager.hold(session);
    } catch (cause) {
      addLog(`Hold failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  async function transferBlind(): Promise<void> {
    const manager = managerRef.current;
    const session = primaryRef.current;
    if (!manager || !session || !destination.trim()) return;
    try {
      const { UserAgent } = await import('sip.js');
      const target = UserAgent.makeURI(sipTarget(destination));
      if (!target) throw new Error('That number cannot be dialled');
      addLog(`Blind transfer to ${destination.trim()}`);
      await manager.transfer(session, target.toString());
    } catch (cause) {
      addLog(`Blind transfer failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  async function transferAttended(): Promise<void> {
    const manager = managerRef.current;
    const session = primaryRef.current;
    if (!manager || !session || !destination.trim() || consulting) return;
    try {
      const { UserAgent } = await import('sip.js');
      const target = UserAgent.makeURI(sipTarget(destination));
      if (!target) throw new Error('That number cannot be dialled');
      if (!manager.isHeld(session)) await manager.hold(session);
      addLog(`Attended transfer: calling ${destination.trim()}`);
      setConsulting(true);
      await manager.call(target.toString());
    } catch (cause) {
      setConsulting(false);
      addLog(`Attended transfer failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  async function transferComplete(): Promise<void> {
    const manager = managerRef.current;
    const primary = primaryRef.current;
    const consult = consultRef.current;
    if (!manager || !primary || !consult) return;
    try {
      addLog('Completing attended transfer');
      await manager.transfer(primary, consult);
    } catch (cause) {
      addLog(`Complete transfer failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  async function pressKey(digit: string): Promise<void> {
    const manager = managerRef.current;
    const session = consultRef.current ?? primaryRef.current;
    if (!manager || !session) return;
    try {
      await manager.sendDTMF(session, digit);
      addLog(`Pressed ${digit}`);
    } catch (cause) {
      addLog(`Key ${digit} failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  const registered = phase !== 'offline' && phase !== 'connecting';
  const inCall = phase === 'calling' || phase === 'in-call';
  const canTalk = phase === 'in-call';

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <section className="space-y-4 rounded-lg border border-slate-200 bg-white p-5 shadow-sm">
        <h2 className="text-sm font-semibold text-slate-900">Register an extension</h2>
        <label className="block">
          <span className="mb-1 block text-sm font-medium text-slate-700">Extension</span>
          <select
            className={selectClass}
            value={extension}
            disabled={phase !== 'offline'}
            data-testid="softphone-extension"
            onChange={(event) => setExtension(event.target.value)}
          >
            {props.extensions.map((entry) => (
              <option key={entry.number} value={entry.number}>
                {entry.number} {entry.displayName}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="mb-1 block text-sm font-medium text-slate-700">SIP password</span>
          <input
            type="password"
            autoComplete="off"
            className={inputClass}
            value={password}
            disabled={phase !== 'offline'}
            onChange={(event) => setPassword(event.target.value)}
          />
          <span className="mt-1 block text-xs text-slate-500">
            Shown once when the extension was created or reset. It stays in this page only.
          </span>
        </label>
        <label className="flex items-center gap-2 text-sm text-slate-700">
          <input
            type="checkbox"
            checked={useTone}
            disabled={phase !== 'offline'}
            onChange={(event) => setUseTone(event.target.checked)}
          />
          Send a test tone instead of the microphone
        </label>
        <div className="flex items-center gap-3">
          {phase === 'offline' || phase === 'connecting' ? (
            <button
              type="button"
              className={buttonClass.primary}
              disabled={phase === 'connecting'}
              onClick={() => void register()}
            >
              {phase === 'connecting' ? 'Connecting…' : 'Register'}
            </button>
          ) : (
            <button
              type="button"
              className={buttonClass.secondary}
              disabled={inCall || phase === 'ringing'}
              onClick={() => {
                void teardown().then(() => setPhase('offline'));
              }}
            >
              Unregister
            </button>
          )}
          <span className="text-sm text-slate-600">
            {phase === 'offline' && 'Offline'}
            {phase === 'connecting' && 'Connecting'}
            {phase === 'registered' && 'Registered'}
            {phase === 'calling' && 'Calling'}
            {phase === 'ringing' && 'Ringing'}
            {phase === 'in-call' && (held ? 'On hold' : consulting ? 'Consult' : 'In call')}
          </span>
        </div>
        <p className="text-xs text-slate-500">Server: {props.wsUrl}</p>
        {error ? (
          <p role="alert" className="text-sm text-red-700">
            {error}
          </p>
        ) : null}
      </section>

      <section className="space-y-4 rounded-lg border border-slate-200 bg-white p-5 shadow-sm">
        <h2 className="text-sm font-semibold text-slate-900">Call</h2>
        <div
          data-testid="softphone-incoming"
          hidden={phase !== 'ringing'}
          role="alert"
          className="flex items-center justify-between gap-3 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2"
        >
          <span className="text-sm font-medium text-emerald-900">Incoming call</span>
        </div>
        <label className="block">
          <span className="mb-1 block text-sm font-medium text-slate-700">
            Number to call or transfer
          </span>
          <input
            className={inputClass}
            value={destination}
            data-testid="softphone-number"
            placeholder="+15551230001 or 101"
            onChange={(event) => setDestination(event.target.value)}
          />
          {props.numbers.length > 0 || props.extensions.length > 0 ? (
            <select
              className={`${selectClass} mt-2`}
              defaultValue=""
              aria-label="Saved numbers"
              onChange={(event) => {
                if (event.target.value) setDestination(event.target.value);
                event.target.value = '';
              }}
            >
              <option value="">Pick a number…</option>
              {props.numbers.map((number) => (
                <option key={number} value={number}>
                  {number}
                </option>
              ))}
              {props.extensions.map((entry) => (
                <option key={entry.number} value={entry.number}>
                  {entry.number} {entry.displayName}
                </option>
              ))}
            </select>
          ) : null}
        </label>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={buttonClass.primary}
            data-testid="softphone-call"
            disabled={!registered || !destination.trim() || inCall || phase === 'ringing'}
            onClick={() => void call()}
          >
            Call
          </button>
          <button
            type="button"
            className={buttonClass.primary}
            data-testid="softphone-answer"
            disabled={phase !== 'ringing'}
            onClick={() => void answer()}
          >
            Answer
          </button>
          <button
            type="button"
            className={buttonClass.danger}
            data-testid="softphone-hangup"
            disabled={!inCall && phase !== 'ringing'}
            onClick={() => void hangUp()}
          >
            Hang up
          </button>
          <button
            type="button"
            className={buttonClass.secondary}
            data-testid="softphone-hold"
            disabled={!canTalk}
            onClick={() => void toggleHold()}
          >
            {held ? 'Resume' : 'Hold'}
          </button>
          <button
            type="button"
            className={buttonClass.secondary}
            data-testid="softphone-transfer-blind"
            disabled={!canTalk || !destination.trim()}
            onClick={() => void transferBlind()}
          >
            Blind transfer
          </button>
          <button
            type="button"
            className={buttonClass.secondary}
            data-testid="softphone-transfer-attended"
            disabled={!canTalk || !destination.trim() || consulting}
            onClick={() => void transferAttended()}
          >
            Attended transfer
          </button>
          <button
            type="button"
            className={buttonClass.secondary}
            data-testid="softphone-transfer-complete"
            disabled={!consulting}
            onClick={() => void transferComplete()}
          >
            Complete transfer
          </button>
        </div>

        <div className="grid w-48 grid-cols-3 gap-2" aria-label="Keypad">
          {PAD.map((digit) => (
            <button
              key={digit}
              type="button"
              className={buttonClass.secondary}
              data-testid={dtmfTestId(digit)}
              disabled={!canTalk && !consulting}
              onClick={() => void pressKey(digit)}
            >
              {digit}
            </button>
          ))}
        </div>
        <audio ref={audioRef} autoPlay />
        {log.length > 0 ? (
          <ol className="max-h-40 space-y-1 overflow-auto font-mono text-xs text-slate-500">
            {log.map((line, index) => (
              <li key={`${index}-${line}`}>{line}</li>
            ))}
          </ol>
        ) : null}
      </section>
    </div>
  );
}
