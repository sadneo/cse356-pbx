'use client';

import { useRouter } from 'next/navigation';
import { type FormEvent, useRef, useState } from 'react';
import { buttonClass, inputClass } from '@/components/ui';

type Outcome =
  { kind: 'idle' } | { kind: 'error'; message: string } | { kind: 'done'; message: string };

async function readError(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as { error?: string } | null;
  return body?.error ?? `The server answered with status ${response.status}.`;
}

/**
 * Uploads a WAV prompt. The file goes straight to object storage with a presigned URL; if the
 * browser cannot reach storage (no CORS, blocked network) it is sent through this server instead.
 * Either way the server validates the file before it becomes an audio asset.
 */
export function AudioUploader() {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'idle' });

  async function uploadThroughServer(file: File, name: string): Promise<Outcome> {
    const form = new FormData();
    form.set('file', file);
    form.set('name', name);
    const response = await fetch('/api/audio/upload', { method: 'POST', body: form });
    return response.ok
      ? { kind: 'done', message: 'Uploaded.' }
      : { kind: 'error', message: await readError(response) };
  }

  async function uploadDirect(file: File, name: string): Promise<Outcome | null> {
    try {
      const presign = await fetch('/api/audio/presign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ size: file.size }),
      });
      if (!presign.ok) return null;
      const { assetId, uploadUrl } = (await presign.json()) as {
        assetId: string;
        uploadUrl: string;
      };

      const put = await fetch(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'audio/wav' },
        body: file,
      });
      if (!put.ok) return null;

      const complete = await fetch('/api/audio/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assetId, name }),
      });
      // A rejected file would be rejected again by the fallback, so report it right away.
      return complete.ok
        ? { kind: 'done', message: 'Uploaded.' }
        : { kind: 'error', message: await readError(complete) };
    } catch {
      return null; // Network or CORS failure while talking to storage.
    }
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const file = data.get('file');
    const name = String(data.get('name') ?? '').trim();
    if (!(file instanceof File) || file.size === 0) {
      setOutcome({ kind: 'error', message: 'Choose a WAV file.' });
      return;
    }
    if (!name) {
      setOutcome({ kind: 'error', message: 'Enter a name for the recording.' });
      return;
    }

    setBusy(true);
    setOutcome({ kind: 'idle' });
    try {
      const result = (await uploadDirect(file, name)) ?? (await uploadThroughServer(file, name));
      setOutcome(result);
      if (result.kind === 'done') {
        formRef.current?.reset();
        router.refresh();
      }
    } catch (error) {
      setOutcome({
        kind: 'error',
        message: error instanceof Error ? error.message : 'Upload failed.',
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form ref={formRef} onSubmit={(event) => void onSubmit(event)} className="max-w-md space-y-4">
      <label className="block">
        <span className="mb-1 block text-sm font-medium text-slate-700">Name</span>
        <input
          name="name"
          required
          maxLength={80}
          placeholder="Welcome greeting"
          className={inputClass}
        />
      </label>
      <label className="block">
        <span className="mb-1 block text-sm font-medium text-slate-700">WAV file</span>
        <input
          name="file"
          type="file"
          accept=".wav,audio/wav,audio/x-wav"
          required
          className="block w-full text-sm text-slate-700 file:mr-3 file:rounded-md file:border-0 file:bg-slate-100 file:px-3 file:py-2 file:text-sm file:font-medium"
        />
        <span className="mt-1 block text-xs text-slate-500">
          16-bit PCM, mono or stereo, 8 to 48 kHz, up to 10 MB. 8 or 16 kHz mono sounds best on the
          phone.
        </span>
      </label>
      {outcome.kind === 'error' ? (
        <p role="alert" className="text-sm text-red-700">
          {outcome.message}
        </p>
      ) : null}
      {outcome.kind === 'done' ? (
        <p role="status" className="text-sm text-emerald-700">
          {outcome.message}
        </p>
      ) : null}
      <button type="submit" disabled={busy} className={buttonClass.primary}>
        {busy ? 'Uploading…' : 'Upload'}
      </button>
    </form>
  );
}
