'use client';

import { useEffect, useSyncExternalStore, type ReactNode } from 'react';

export type NoticeTone = 'success' | 'error';

interface Notice {
  id: number;
  tone: NoticeTone;
  message: string;
  expiresAt: number;
}

interface NoticeContextValue {
  notify: (tone: NoticeTone, message: string) => void;
}

const DISMISS_MS = 4000;
const MAX_NOTICES = 3;
const STORAGE_KEY = 'pbx-notices';
const EMPTY: Notice[] = [];

let nextId = 1;
let notices: Notice[] = [];
let hydrated = false;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function persist(): void {
  if (typeof window === 'undefined') return;
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(notices));
  } catch {
    // Private mode can reject sessionStorage writes.
  }
}

function hydrateFromStorage(): void {
  if (hydrated || typeof window === 'undefined') return;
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
  hydrateFromStorage();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): Notice[] {
  hydrateFromStorage();
  return notices;
}

function getServerSnapshot(): Notice[] {
  return EMPTY;
}

/**
 * Bottom-right toasts for dashboard informs. Stored outside React (and in sessionStorage) so a
 * server-action re-render of the page does not swallow the message.
 */
export function notify(tone: NoticeTone, message: string): void {
  hydrateFromStorage();
  const text = message.trim();
  if (!text) return;
  const id = nextId++;
  notices = [...notices, { id, tone, message: text, expiresAt: Date.now() + DISMISS_MS }].slice(
    -MAX_NOTICES,
  );
  persist();
  emit();
}

function dismiss(id: number): void {
  notices = notices.filter((notice) => notice.id !== id);
  persist();
  emit();
}

export function NoticeProvider({ children }: { children: ReactNode }) {
  const current = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  return (
    <>
      {children}
      <div
        className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2"
        aria-live="polite"
        aria-relevant="additions"
      >
        {current.map((notice) => (
          <NoticeCard key={notice.id} notice={notice} />
        ))}
      </div>
    </>
  );
}

function NoticeCard({ notice }: { notice: Notice }) {
  useEffect(() => {
    const remaining = Math.max(0, notice.expiresAt - Date.now());
    const timer = window.setTimeout(() => dismiss(notice.id), remaining);
    return () => window.clearTimeout(timer);
  }, [notice.id, notice.expiresAt]);

  const error = notice.tone === 'error';
  return (
    <div
      role={error ? 'alert' : 'status'}
      className={`pointer-events-auto rounded-md border px-3 py-2 text-sm shadow-lg ${
        error
          ? 'border-red-200 bg-white text-red-800'
          : 'border-emerald-200 bg-white text-emerald-900'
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
