import { getServerEnv } from '@/lib/env';
import { DidwwClient } from './client';

export function getDidwwClient(): DidwwClient | null {
  const env = getServerEnv();
  if (!env.DIDWW_API_BASE || !env.DIDWW_API_KEY) return null;
  return new DidwwClient({ apiBase: env.DIDWW_API_BASE, apiKey: env.DIDWW_API_KEY });
}

/** Host DIDWW should INVITE. Empty locally; the course VM sets the public SIP edge. */
export function didwwTrunkTarget(): { host: string; port: number } | null {
  const env = getServerEnv();
  const host = env.DIDWW_TRUNK_HOST;
  if (!host) return null;
  return { host, port: env.DIDWW_TRUNK_PORT };
}
