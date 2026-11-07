"use client";

import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { buttonClass } from "./ui";

export type NoticeTone = "success" | "error";

interface Notice {
  id: number;
  tone: NoticeTone;
  message: string;
  expiresAt: number;
}

export interface SecretNotice {
  label: string;
  value: string;
}

interface StoreSnapshot {
  notices: Notice[];
  secret: SecretNotice | null;
}

interface NoticeContextValue {
  notify: (tone: NoticeTone, message: string) => void;
}

const DISMISS_MS = 4000;
const MAX_NOTICES = 3;
const STORAGE_KEY = "pbx-notices";
const EMPTY: Notice[] = [];
const EMPTY_SNAPSHOT: StoreSnapshot = { notices: EMPTY, secret: null };

let nextId = 1;
let notices: Notice[] = [];
let secret: SecretNotice | null = null;
let snapshot: StoreSnapshot = EMPTY_SNAPSHOT;
let hydrated = false;
const listeners = new Set<() => void>();

function emit(): void {
  snapshot = { notices, secret };
  for (const listener of listeners) listener();
}

function persist(): void {
  if (typeof window === "undefined") return;
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(notices));
  } catch {
    // Private mode can reject sessionStorage writes.
  }
}

function hydrateFromStorage(): void {
  if (hydrated || typeof window === "undefined") return;
  hydrated = true;
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Notice[]) : [];
    if (!Array.isArray(parsed)) return;
    const now = Date.now();
    notices = parsed.filter((notice) => notice.expiresAt > now);
    nextId = notices.reduce((max, notice) => Math.max(max, notice.id), 0) + 1;
  } catch {
    notices = [];
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): StoreSnapshot {
  return snapshot;
}

function getServerSnapshot(): StoreSnapshot {
  return EMPTY_SNAPSHOT;
}

/**
 * Bottom-right toasts for dashboard informs. Stored outside React (and in sessionStorage) so a
 * server-action re-render of the page does not swallow the message.
 */
export function notify(tone: NoticeTone, message: string): void {
  hydrated = true;
  const text = message.trim();
  if (!text) return;
  const id = nextId++;
  notices = [...notices, { id, tone, message: text, expiresAt: Date.now() + DISMISS_MS }].slice(
    -MAX_NOTICES,
  );
  persist();
  emit();
}

/** One-time secret (SIP password). Replaces any previous secret; not written to sessionStorage. */
export function showSecret(next: SecretNotice): void {
  hydrated = true;
  secret = { label: next.label.trim(), value: next.value };
  emit();
}

function dismiss(id: number): void {
  notices = notices.filter((notice) => notice.id !== id);
  persist();
  emit();
}

function dismissSecret(): void {
  secret = null;
  emit();
}

/**
 * Bottom-right toasts for dashboard informs. sessionStorage is applied in useEffect so the first
 * client snapshot stays empty like the server, which avoids a Next.js hydration warning.
 */
export function NoticeProvider({ children }: { children: ReactNode }) {
  const current = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  useEffect(() => {
    hydrateFromStorage();
    emit();
  }, []);

  return (
    <>
      {children}
      <div
        className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2"
        aria-live="polite"
        aria-relevant="additions"
      >
        {current.secret ? <SecretCard secret={current.secret} /> : null}
        {current.notices.map((notice) => (
          <NoticeCard key={notice.id} notice={notice} />
        ))}
      </div>
    </>
  );
}

function SecretCard({ secret: shown }: { secret: SecretNotice }) {
  const [copied, setCopied] = useState(false);
  return (
    <div
      role="status"
      className="pointer-events-auto rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 shadow-lg"
    >
      <div className="flex items-start gap-2">
        <div className="flex-1">
          <p className="font-medium">{shown.label}</p>
          <p className="mt-1 text-xs text-amber-800">
            Copy it now. It is not stored and cannot be shown again.
          </p>
          <code className="mt-2 block break-all rounded bg-white px-2 py-1 font-mono text-sm text-slate-900">
            {shown.value}
          </code>
        </div>
        <button
          type="button"
          className="shrink-0 text-xs text-slate-500 hover:text-slate-800"
          onClick={dismissSecret}
          aria-label="Dismiss"
        >
          Close
        </button>
      </div>
      <button
        type="button"
        className={`${buttonClass.secondary} mt-2`}
        onClick={() => {
          void navigator.clipboard.writeText(shown.value).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 2000);
          });
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

function NoticeCard({ notice }: { notice: Notice }) {
  useEffect(() => {
    const remaining = Math.max(0, notice.expiresAt - Date.now());
    const timer = window.setTimeout(() => dismiss(notice.id), remaining);
    return () => window.clearTimeout(timer);
  }, [notice.id, notice.expiresAt]);

  const error = notice.tone === "error";
  return (
    <div
      role={error ? "alert" : "status"}
      className={`pointer-events-auto rounded-md border px-3 py-2 text-sm shadow-lg ${
        error
          ? "border-red-200 bg-white text-red-800"
          : "border-emerald-200 bg-white text-emerald-900"
      }`}
    >
      <div className="flex items-start gap-2">
        <p className="flex-1">{notice.message}</p>
        <button
          type="button"
          className="shrink-0 text-xs text-slate-500 hover:text-slate-800"
          onClick={() => dismiss(notice.id)}
          aria-label="Dismiss"
        >
          Close
        </button>
      </div>
    </div>
  );
}

/** Login/register pages still keep field errors inline; this only supplies the corner toast. */
export function useNotice(): NoticeContextValue {
  return { notify };
}
