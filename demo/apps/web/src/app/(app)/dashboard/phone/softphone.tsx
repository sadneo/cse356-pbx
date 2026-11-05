'use client';

import type { Web } from 'sip.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { buttonClass, inputClass } from '@/components/ui';

type SimpleUser = Web.SimpleUser;

export interface SoftphoneProps {
  /** WebSocket URL of the SIP edge (Kamailio), for example ws://localhost:8080 or wss://sip.example.com:8443. */
  wsUrl: string;
  sipDomain: string;
  /** Optional STUN server; without one only local network candidates are used. */
  stunUrl?: string;
  extensions: { number: string; displayName: string }[];
  /** Business numbers offered as quick dial targets. */
  numbers: string[];
}

type Phase = 'offline' | 'connecting' | 'registered' | 'calling' | 'ringing' | 'in-call';

const PAD = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];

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
 * Browser phone for testing call flows without a desk phone: registers an extension over
 * SIP/WebSocket (WebRTC media through RTPEngine), dials a number and sends key presses.
 *
 * The password is only kept in memory while the page is open.
 */
export function Softphone(props: SoftphoneProps) {
  const [extension, setExtension] = useState(props.extensions[0]?.number ?? '');
  const [password, setPassword] = useState('');
  const [useTone, setUseTone] = useState(false);
  const [destination, setDestination] = useState(props.numbers[0] ?? '');
  const [phase, setPhase] = useState<Phase>('offline');
  const [muted, setMuted] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const userRef = useRef<SimpleUser | null>(null);
  const audioRef = useRef<HTMLAudioElement>(null);

  const addLog = useCallback((line: string) => {
    const time = new Date().toLocaleTimeString('en-GB');
    setLog((current) => [`${time} ${line}`, ...current].slice(0, 40));
  }, []);

  const teardown = useCallback(async () => {
    const user = userRef.current;
    userRef.current = null;
    if (!user) return;
    try {
      await user.unregister();
    } catch {
      // Already unregistered or the socket is gone; nothing to clean up.
    }
    try {
      await user.disconnect();
    } catch {
      // Same as above.
    }
  }, []);

  // Leaving the page must not leave a registration behind.
  useEffect(() => () => void teardown(), [teardown]);

  async function register(): Promise<void> {
    setError(null);
    if (!extension || !password) {
      setError('Choose an extension and enter its SIP password.');
      return;
    }
    setPhase('connecting');
    try {
      const { Web, UserAgent } = await import('sip.js');
      const aor = `sip:${extension}@${props.sipDomain}`;
      if (!UserAgent.makeURI(aor)) throw new Error(`"${aor}" is not a valid SIP address`);

      const user = new Web.SimpleUser(props.wsUrl, {
        aor,
        media: { remote: audioRef.current ? { audio: audioRef.current } : {} },
        userAgentOptions: {
          authorizationUsername: extension,
          authorizationPassword: password,
          displayName: `Test phone ${extension}`,
          logLevel: 'warn',
          // The tone replaces the microphone when requested; otherwise the browser asks for it.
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
            addLog(`Registered as ${extension}`);
            setPhase('registered');
          },
          onUnregistered: () => addLog('Unregistered'),
          // A call for this extension, for example from a ring group in a call flow.
          onCallReceived: () => {
            addLog('Incoming call');
            setPhase('ringing');
          },
          onCallAnswered: () => {
            addLog('Call answered');
            setPhase('in-call');
          },
          onCallHangup: () => {
            addLog('Call ended');
            setMuted(false);
            setPhase('registered');
          },
        },
      });
      userRef.current = user;
      await user.connect();
      await user.register();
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
    const user = userRef.current;
    if (!user || !destination.trim()) return;
    try {
      const { UserAgent } = await import('sip.js');
      const target = UserAgent.makeURI(`sip:${destination.trim()}@${props.sipDomain}`);
      if (!target) throw new Error('That number cannot be dialled');
      addLog(`Dialling ${destination.trim()}`);
      setPhase('calling');
      await user.call(target.toString());
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(`Call failed: ${message}`);
      addLog(`Call failed: ${message}`);
      setPhase('registered');
    }
  }

  async function answer(): Promise<void> {
    try {
      await userRef.current?.answer();
    } catch (cause) {
      addLog(`Answer failed: ${cause instanceof Error ? cause.message : String(cause)}`);
      setPhase('registered');
    }
  }

  async function decline(): Promise<void> {
    try {
      await userRef.current?.decline();
    } catch (cause) {
      addLog(`Decline failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    setPhase('registered');
  }

  async function hangUp(): Promise<void> {
    try {
      await userRef.current?.hangup();
    } catch (cause) {
      addLog(`Hang up failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  async function pressKey(digit: string): Promise<void> {
    try {
      await userRef.current?.sendDTMF(digit);
      addLog(`Pressed ${digit}`);
    } catch (cause) {
      addLog(`Key ${digit} failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  function toggleMute(): void {
    const user = userRef.current;
    if (!user) return;
    if (muted) user.unmute();
    else user.mute();
    setMuted(!muted);
  }

  const registered = phase === 'registered';
  const inCall = phase === 'calling' || phase === 'in-call';

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <section className="space-y-4 rounded-lg border border-slate-200 bg-white p-5 shadow-sm">
        <h2 className="text-sm font-semibold text-slate-900">1. Register an extension</h2>
        <label className="block">
          <span className="mb-1 block text-sm font-medium text-slate-700">Extension</span>
          <select
            className={inputClass}
            value={extension}
            disabled={phase !== 'offline'}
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
            The password was shown once when the extension was created (or reset). It stays in this
            page only.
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
          <span className="text-sm text-slate-600" data-testid="phone-status">
            {phase === 'offline' && 'Offline'}
            {phase === 'connecting' && 'Connecting'}
            {phase === 'registered' && 'Registered'}
            {phase === 'calling' && 'Calling'}
            {phase === 'ringing' && 'Ringing'}
            {phase === 'in-call' && 'In call'}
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
        <h2 className="text-sm font-semibold text-slate-900">2. Make or answer a call</h2>
        {phase === 'ringing' ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2"
          >
            <span className="text-sm font-medium text-emerald-900">Incoming call</span>
            <span className="flex gap-2">
              <button type="button" className={buttonClass.primary} onClick={() => void answer()}>
                Answer
              </button>
              <button type="button" className={buttonClass.danger} onClick={() => void decline()}>
                Decline
              </button>
            </span>
          </div>
        ) : null}
        <label className="block">
          <span className="mb-1 block text-sm font-medium text-slate-700">Number to call</span>
          <input
            className={inputClass}
            value={destination}
            list="softphone-numbers"
            disabled={!registered}
            placeholder="+15551230001 or 101"
            onChange={(event) => setDestination(event.target.value)}
          />
          <datalist id="softphone-numbers">
            {props.numbers.map((number) => (
              <option key={number} value={number} />
            ))}
            {props.extensions.map((entry) => (
              <option key={entry.number} value={entry.number} />
            ))}
          </datalist>
        </label>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={buttonClass.primary}
            disabled={!registered || !destination.trim()}
            onClick={() => void call()}
          >
            Call
          </button>
          <button
            type="button"
            className={buttonClass.danger}
            disabled={!inCall}
            onClick={() => void hangUp()}
          >
            Hang up
          </button>
          <button
            type="button"
            className={buttonClass.secondary}
            disabled={phase !== 'in-call'}
            onClick={toggleMute}
          >
            {muted ? 'Unmute' : 'Mute'}
          </button>
        </div>

        <div className="grid w-48 grid-cols-3 gap-2" aria-label="Keypad">
          {PAD.map((digit) => (
            <button
              key={digit}
              type="button"
              className={buttonClass.secondary}
              disabled={phase !== 'in-call'}
              onClick={() => void pressKey(digit)}
            >
              {digit}
            </button>
          ))}
        </div>
        <audio ref={audioRef} autoPlay />
      </section>

      <section className="rounded-lg border border-slate-200 bg-white p-5 shadow-sm lg:col-span-2">
        <h2 className="mb-2 text-sm font-semibold text-slate-900">Activity</h2>
        {log.length === 0 ? (
          <p className="text-sm text-slate-500">Nothing yet.</p>
        ) : (
          <ul
            className="max-h-48 space-y-0.5 overflow-y-auto font-mono text-xs text-slate-700"
            data-testid="phone-log"
          >
            {log.map((line, index) => (
              <li key={`${index}-${line}`}>{line}</li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
