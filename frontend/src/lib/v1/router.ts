import { uuidSchema } from '@/lib/validation';
import { z } from 'zod';
import { type AuthMode, type V1Context, json, readJson, runV1, wav } from './http';
import { ServiceError, forbidden } from './errors';
import { optionalQueryDate, optionalQueryEnum } from './query';
import { isPlatformAdmin } from '@/lib/env';
import {
  addUser,
  addUserSchema,
  getAccount,
  getInvoice,
  getPrices,
  listInvoices,
  listUsers,
  loginForApiKey,
  loginSchema,
  signupAccount,
  signupSchema,
  updateAccount,
  updateAccountSchema,
} from './services/accounts';
import { audioFile, deleteAudio, listAudio, uploadAudio } from './services/audio';
import {
  addBlockSchema,
  addBlockedCaller,
  listBlocklist,
  removeBlockedCaller,
} from './services/blocklist';
import {
  deleteVoicemail,
  listRecordings,
  listVoicemail,
  recordingAudio,
  searchCalls,
  setVoicemailRead,
  voicemailAudio,
} from './services/calls';
import {
  createExtension,
  createExtensionSchema,
  deleteExtension,
  listExtensions,
  resetExtensionPassword,
  updateExtension,
  updateExtensionSchema,
} from './services/extensions';
import {
  createFlow,
  createFlowSchema,
  deleteFlow,
  getFlow,
  listFlows,
  saveFlow,
  saveFlowSchema,
} from './services/flows';
import {
  attachCardSchema,
  createSetupIntent,
  deletePaymentMethod,
  listPaymentMethods,
  payInvoice,
  savePaymentMethod,
} from './services/billing';
import { createApiKey, listApiKeys, revokeApiKey } from './services/keys';
import {
  createNumber,
  createNumberSchema,
  deleteNumber,
  listNumbers,
  searchAvailableNumbers,
  searchNumbersSchema,
  updateNumber,
  updateNumberSchema,
} from './services/numbers';
import {
  closeTicket,
  createTicket,
  createTicketSchema,
  getTicket,
  listOpenTicketsForPlatform,
  listTickets,
} from './services/tickets';

interface Route {
  method: string;
  pattern: string;
  auth: AuthMode;
  handle: (ctx: V1Context) => Promise<Response>;
}

function match(pattern: string, parts: string[]): Record<string, string> | null {
  const expected = pattern.split('/').filter(Boolean);
  if (expected.length !== parts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < expected.length; i += 1) {
    const piece = expected[i] ?? '';
    const value = parts[i] ?? '';
    if (piece.startsWith(':')) params[piece.slice(1)] = value;
    else if (piece !== value) return null;
  }
  return params;
}

function requireAuth(ctx: V1Context) {
  if (!ctx.auth) throw new ServiceError(401, 'Not authenticated');
  return ctx.auth;
}

function idParam(ctx: V1Context, name: string): string {
  const value = ctx.params[name];
  if (!value || !uuidSchema.safeParse(value).success) {
    throw new ServiceError(404, 'Not found');
  }
  return value;
}

function queryInt(url: URL, name: string, fallback: number, min: number, max: number): number {
  const raw = url.searchParams.get(name);
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** API lists default to 50 rows so course tools get a page without extra query params. */
function queryPage(url: URL): { page: number; pageSize: number } {
  return {
    page: queryInt(url, 'page', 1, 1, 10_000),
    pageSize: queryInt(url, 'pageSize', 50, 1, 100),
  };
}

const routes: Route[] = [
  {
    method: 'POST',
    pattern: '/accounts',
    auth: 'none',
    handle: async ({ request }) =>
      json(await signupAccount(await readJson(request, signupSchema)), 201),
  },
  {
    method: 'POST',
    pattern: '/tokens',
    auth: 'none',
    handle: async ({ request }) =>
      json(await loginForApiKey(await readJson(request, loginSchema)), 201),
  },
  {
    method: 'GET',
    pattern: '/account',
    auth: 'read',
    handle: async (ctx) => json({ account: await getAccount(requireAuth(ctx).tenant.id) }),
  },
  {
    method: 'PATCH',
    pattern: '/account',
    auth: 'manage',
    handle: async (ctx) =>
      json({
        account: await updateAccount(
          requireAuth(ctx).tenant.id,
          await readJson(ctx.request, updateAccountSchema),
        ),
      }),
  },
  {
    method: 'GET',
    pattern: '/prices',
    auth: 'none',
    handle: async () => json({ prices: await getPrices() }),
  },
  {
    method: 'GET',
    pattern: '/invoices',
    auth: 'read',
    handle: async (ctx) => {
      const result = await listInvoices(requireAuth(ctx).tenant.id, queryPage(ctx.url));
      return json({
        invoices: result.rows,
        page: result.page,
        pageSize: result.pageSize,
        total: result.total,
      });
    },
  },
  {
    method: 'GET',
    pattern: '/invoices/:id',
    auth: 'read',
    handle: async (ctx) => json(await getInvoice(requireAuth(ctx).tenant.id, idParam(ctx, 'id'))),
  },
  {
    method: 'POST',
    pattern: '/invoices/:id/pay',
    auth: 'manage',
    handle: async (ctx) => json(await payInvoice(requireAuth(ctx).tenant.id, idParam(ctx, 'id'))),
  },
  {
    method: 'GET',
    pattern: '/account/payment-methods',
    auth: 'read',
    handle: async (ctx) =>
      json({ paymentMethods: await listPaymentMethods(requireAuth(ctx).tenant.id) }),
  },
  {
    method: 'POST',
    pattern: '/account/payment-methods',
    auth: 'manage',
    handle: async (ctx) => {
      const body = await readJson(ctx.request, attachCardSchema);
      return json(await savePaymentMethod(requireAuth(ctx).tenant.id, body.setupIntentId), 201);
    },
  },
  {
    method: 'DELETE',
    pattern: '/account/payment-methods/:id',
    auth: 'manage',
    handle: async (ctx) => {
      await deletePaymentMethod(requireAuth(ctx).tenant.id, idParam(ctx, 'id'));
      return json({ ok: true });
    },
  },
  {
    method: 'POST',
    pattern: '/account/setup-intents',
    auth: 'manage',
    handle: async (ctx) => json(await createSetupIntent(requireAuth(ctx).tenant.id), 201),
  },
  {
    method: 'GET',
    pattern: '/users',
    auth: 'read',
    handle: async (ctx) => json({ users: await listUsers(requireAuth(ctx).tenant.id) }),
  },
  {
    method: 'POST',
    pattern: '/users',
    auth: 'manage',
    handle: async (ctx) =>
      json(
        await addUser(requireAuth(ctx).tenant.id, await readJson(ctx.request, addUserSchema)),
        201,
      ),
  },
  {
    method: 'GET',
    pattern: '/api-keys',
    auth: 'manage',
    handle: async (ctx) => json({ apiKeys: await listApiKeys(requireAuth(ctx).tenant.id) }),
  },
  {
    method: 'POST',
    pattern: '/api-keys',
    auth: 'manage',
    handle: async (ctx) => {
      const body = await readJson(
        ctx.request,
        z.object({ name: z.string().trim().min(1).max(60) }),
      );
      return json(await createApiKey(requireAuth(ctx).tenant.id, body.name), 201);
    },
  },
  {
    method: 'DELETE',
    pattern: '/api-keys/:id',
    auth: 'manage',
    handle: async (ctx) => {
      await revokeApiKey(requireAuth(ctx).tenant.id, idParam(ctx, 'id'));
      return json({ ok: true });
    },
  },
  {
    method: 'GET',
    pattern: '/extensions',
    auth: 'read',
    handle: async (ctx) => json({ extensions: await listExtensions(requireAuth(ctx).tenant.id) }),
  },
  {
    method: 'POST',
    pattern: '/extensions',
    auth: 'manage',
    handle: async (ctx) => {
      const auth = requireAuth(ctx);
      return json(
        await createExtension(auth.tenant, await readJson(ctx.request, createExtensionSchema)),
        201,
      );
    },
  },
  {
    method: 'PATCH',
    pattern: '/extensions/:id',
    auth: 'manage',
    handle: async (ctx) =>
      json(
        await updateExtension(
          requireAuth(ctx).tenant.id,
          idParam(ctx, 'id'),
          await readJson(ctx.request, updateExtensionSchema),
        ),
      ),
  },
  {
    method: 'DELETE',
    pattern: '/extensions/:id',
    auth: 'manage',
    handle: async (ctx) => {
      await deleteExtension(requireAuth(ctx).tenant.id, idParam(ctx, 'id'));
      return json({ ok: true });
    },
  },
  {
    method: 'POST',
    pattern: '/extensions/:id/password',
    auth: 'manage',
    handle: async (ctx) =>
      json(await resetExtensionPassword(requireAuth(ctx).tenant, idParam(ctx, 'id'))),
  },
  {
    method: 'GET',
    pattern: '/numbers',
    auth: 'read',
    handle: async (ctx) => json({ numbers: await listNumbers(requireAuth(ctx).tenant.id) }),
  },
  {
    method: 'GET',
    pattern: '/numbers/available',
    auth: 'read',
    handle: async (ctx) => {
      const parsed = searchNumbersSchema.safeParse({
        country: ctx.url.searchParams.get('country') ?? undefined,
        areaCode: ctx.url.searchParams.get('areaCode') || undefined,
        kind: optionalQueryEnum(ctx.url, 'kind', ['local', 'toll_free']),
      });
      if (!parsed.success)
        throw new ServiceError(400, parsed.error.issues[0]?.message ?? 'Invalid search');
      return json({ available: await searchAvailableNumbers(parsed.data) });
    },
  },
  {
    method: 'POST',
    pattern: '/numbers',
    auth: 'manage',
    handle: async (ctx) =>
      json(
        await createNumber(
          requireAuth(ctx).tenant.id,
          await readJson(ctx.request, createNumberSchema),
        ),
        201,
      ),
  },
  {
    method: 'PATCH',
    pattern: '/numbers/:id',
    auth: 'manage',
    handle: async (ctx) =>
      json(
        await updateNumber(
          requireAuth(ctx).tenant.id,
          idParam(ctx, 'id'),
          await readJson(ctx.request, updateNumberSchema),
        ),
      ),
  },
  {
    method: 'DELETE',
    pattern: '/numbers/:id',
    auth: 'manage',
    handle: async (ctx) => {
      await deleteNumber(requireAuth(ctx).tenant.id, idParam(ctx, 'id'));
      return json({ ok: true });
    },
  },
  {
    method: 'GET',
    pattern: '/flows',
    auth: 'read',
    handle: async (ctx) => json({ flows: await listFlows(requireAuth(ctx).tenant.id) }),
  },
  {
    method: 'POST',
    pattern: '/flows',
    auth: 'manage',
    handle: async (ctx) => {
      const auth = requireAuth(ctx);
      return json(
        await createFlow(
          auth.tenant.id,
          auth.actor?.id ?? null,
          await readJson(ctx.request, createFlowSchema),
        ),
        201,
      );
    },
  },
  {
    method: 'GET',
    pattern: '/flows/:id',
    auth: 'read',
    handle: async (ctx) => json(await getFlow(requireAuth(ctx).tenant.id, idParam(ctx, 'id'))),
  },
  {
    method: 'PATCH',
    pattern: '/flows/:id',
    auth: 'manage',
    handle: async (ctx) => {
      const auth = requireAuth(ctx);
      return json(
        await saveFlow(
          auth.tenant.id,
          auth.actor?.id ?? null,
          idParam(ctx, 'id'),
          await readJson(ctx.request, saveFlowSchema),
        ),
      );
    },
  },
  {
    method: 'DELETE',
    pattern: '/flows/:id',
    auth: 'manage',
    handle: async (ctx) => {
      await deleteFlow(requireAuth(ctx).tenant.id, idParam(ctx, 'id'));
      return json({ ok: true });
    },
  },
  {
    method: 'GET',
    pattern: '/support/tickets',
    auth: 'read',
    handle: async (ctx) => {
      const auth = requireAuth(ctx);
      if (!auth.actor || !isPlatformAdmin(auth.actor.email)) {
        throw forbidden('Only the platform operator can list open tickets of every account.');
      }
      const result = await listOpenTicketsForPlatform(queryPage(ctx.url));
      return json({
        tickets: result.rows,
        page: result.page,
        pageSize: result.pageSize,
        total: result.total,
      });
    },
  },
  {
    method: 'GET',
    pattern: '/tickets',
    auth: 'read',
    handle: async (ctx) => {
      const status = optionalQueryEnum(ctx.url, 'status', ['open', 'closed']);
      const result = await listTickets(requireAuth(ctx).tenant.id, queryPage(ctx.url), status);
      return json({
        tickets: result.rows,
        page: result.page,
        pageSize: result.pageSize,
        total: result.total,
      });
    },
  },
  {
    method: 'POST',
    pattern: '/tickets',
    auth: 'read',
    handle: async (ctx) => {
      const auth = requireAuth(ctx);
      return json(
        await createTicket(
          auth.tenant.id,
          auth.actor?.id ?? null,
          await readJson(ctx.request, createTicketSchema),
        ),
        201,
      );
    },
  },
  {
    method: 'GET',
    pattern: '/tickets/:id',
    auth: 'read',
    handle: async (ctx) => json(await getTicket(requireAuth(ctx).tenant.id, idParam(ctx, 'id'))),
  },
  {
    method: 'POST',
    pattern: '/tickets/:id/close',
    auth: 'read',
    handle: async (ctx) => json(await closeTicket(requireAuth(ctx).tenant.id, idParam(ctx, 'id'))),
  },
  {
    method: 'GET',
    pattern: '/blocklist',
    auth: 'read',
    handle: async (ctx) => json({ blocklist: await listBlocklist(requireAuth(ctx).tenant.id) }),
  },
  {
    method: 'POST',
    pattern: '/blocklist',
    auth: 'manage',
    handle: async (ctx) => {
      const body = await readJson(ctx.request, addBlockSchema);
      return json(await addBlockedCaller(requireAuth(ctx).tenant.id, body.callerE164), 201);
    },
  },
  {
    method: 'DELETE',
    pattern: '/blocklist/:id',
    auth: 'manage',
    handle: async (ctx) => {
      await removeBlockedCaller(requireAuth(ctx).tenant.id, idParam(ctx, 'id'));
      return json({ ok: true });
    },
  },
  {
    method: 'GET',
    pattern: '/calls',
    auth: 'read',
    handle: async (ctx) => {
      const { url } = ctx;
      return json(
        await searchCalls(requireAuth(ctx).tenant.id, {
          number: url.searchParams.get('number') ?? undefined,
          from: optionalQueryDate(url, 'from'),
          to: optionalQueryDate(url, 'to'),
          direction: optionalQueryEnum(url, 'direction', ['incoming', 'outgoing', 'internal']),
          extension: url.searchParams.get('extension') ?? undefined,
          outcome: optionalQueryEnum(url, 'outcome', [
            'answered',
            'busy',
            'no_answer',
            'failed',
            'blocked',
          ]),
          page: queryInt(url, 'page', 1, 1, 10_000),
          pageSize: queryInt(url, 'pageSize', 50, 1, 100),
        }),
      );
    },
  },
  {
    method: 'GET',
    pattern: '/voicemail',
    auth: 'read',
    handle: async (ctx) => {
      const result = await listVoicemail(requireAuth(ctx).tenant.id, queryPage(ctx.url));
      return json({
        voicemail: result.rows,
        page: result.page,
        pageSize: result.pageSize,
        total: result.total,
      });
    },
  },
  {
    method: 'DELETE',
    pattern: '/voicemail/:id',
    auth: 'manage',
    handle: async (ctx) => {
      await deleteVoicemail(requireAuth(ctx).tenant.id, idParam(ctx, 'id'));
      return json({ ok: true });
    },
  },
  {
    method: 'PATCH',
    pattern: '/voicemail/:id',
    auth: 'read',
    handle: async (ctx) => {
      const body = await readJson(ctx.request, z.object({ isRead: z.boolean() }));
      return json(
        await setVoicemailRead(requireAuth(ctx).tenant.id, idParam(ctx, 'id'), body.isRead),
      );
    },
  },
  {
    method: 'GET',
    pattern: '/voicemail/:id/audio',
    auth: 'read',
    handle: async (ctx) =>
      wav(await voicemailAudio(requireAuth(ctx).tenant.id, idParam(ctx, 'id'))),
  },
  {
    method: 'GET',
    pattern: '/recordings',
    auth: 'read',
    handle: async (ctx) => {
      const result = await listRecordings(requireAuth(ctx).tenant.id, queryPage(ctx.url));
      return json({
        recordings: result.rows,
        page: result.page,
        pageSize: result.pageSize,
        total: result.total,
      });
    },
  },
  {
    method: 'GET',
    pattern: '/recordings/:id/audio',
    auth: 'read',
    handle: async (ctx) =>
      wav(await recordingAudio(requireAuth(ctx).tenant.id, idParam(ctx, 'id'))),
  },
  {
    method: 'GET',
    pattern: '/audio',
    auth: 'read',
    handle: async (ctx) => json({ audio: await listAudio(requireAuth(ctx).tenant.id) }),
  },
  {
    method: 'POST',
    pattern: '/audio',
    auth: 'manage',
    handle: async (ctx) => {
      const form = await ctx.request.formData().catch(() => null);
      const file = form?.get('file');
      const name = String(form?.get('name') ?? '');
      if (!(file instanceof File)) throw new ServiceError(400, 'Choose a WAV file.');
      return json(
        await uploadAudio(
          requireAuth(ctx).tenant.id,
          name,
          new Uint8Array(await file.arrayBuffer()),
        ),
        201,
      );
    },
  },
  {
    method: 'DELETE',
    pattern: '/audio/:id',
    auth: 'manage',
    handle: async (ctx) => {
      await deleteAudio(requireAuth(ctx).tenant.id, idParam(ctx, 'id'));
      return json({ ok: true });
    },
  },
  {
    method: 'GET',
    pattern: '/audio/:id/audio',
    auth: 'read',
    handle: async (ctx) => wav(await audioFile(requireAuth(ctx).tenant.id, idParam(ctx, 'id'))),
  },
];

/** Routes the OpenAPI document is built from, so descriptions stay next to the HTTP table. */
export function listedRoutes(): { method: string; pattern: string; auth: AuthMode }[] {
  return routes.map(({ method, pattern, auth }) => ({ method, pattern, auth }));
}

export async function dispatchV1(
  method: string,
  request: Request,
  parts: string[],
): Promise<Response> {
  for (const route of routes) {
    if (route.method !== method) continue;
    const params = match(route.pattern, parts);
    if (!params) continue;
    return runV1(request, route.auth, params, route.handle);
  }
  return json({ error: 'Not found' }, 404);
}
