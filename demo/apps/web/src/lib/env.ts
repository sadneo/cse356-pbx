import { z } from 'zod';

/**
 * Server-side configuration, validated once so a missing secret fails loudly at the first request
 * instead of producing confusing errors later. `infra/scripts/stack.mjs` generates a matching
 * `apps/web/.env.local` for local development.
 */
const serverEnvSchema = z.object({
  DATABASE_URL: z.string().url(),

  /** Shared with FreeSWITCH: basic-auth credentials for xml_curl, CDR and voicemail upload. */
  FREESWITCH_XML_CURL_USER: z.string().min(1).default('freeswitch'),
  FREESWITCH_XML_CURL_SECRET: z.string().min(16, 'must be at least 16 characters'),
  /** How FreeSWITCH reaches this app (used to build prompt URLs inside dialplan XML). */
  FREESWITCH_WEB_BASE_URL: z.string().url().default('http://host.docker.internal:3000'),
  /** Kamailio's internal SIP URI; every bridged call leg is routed through it. */
  KAMAILIO_SIP_URI: z
    .string()
    .regex(/^sip:[^\s;]+$/, 'must look like sip:host:port')
    .default('sip:172.28.0.20:5070'),

  /** Optional so a deployment can use the default AWS endpoint resolution. */
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_BUCKET: z.string().min(3).default('pbx-media'),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
  S3_FORCE_PATH_STYLE: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),

  /**
   * Dashboard sessions use random tokens whose SHA-256 is stored in the database, so this secret
   * does not sign anything today. It is required so deployments already provide a long random
   * value for features that will need one (signed links, CSRF tokens).
   */
  SESSION_SECRET: z.string().min(32, 'must be at least 32 characters'),

  /** Set to "false" on a closed deployment where accounts are created by an operator only. */
  ALLOW_REGISTRATION: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),

  /** New businesses get the SIP domain `<slug>.<suffix>`; the browser softphone reads the same value. */
  NEXT_PUBLIC_SIP_DOMAIN_SUFFIX: z
    .string()
    .regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/, 'must be a DNS name')
    .default('sip.pbx.local'),
});

export type ServerEnv = z.infer<typeof serverEnvSchema>;

let cached: ServerEnv | undefined;

/** Returns the validated environment; throws with a readable message when it is incomplete. */
export function getServerEnv(): ServerEnv {
  if (cached) return cached;
  const result = serverEnvSchema.safeParse(process.env);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid server environment: ${problems}`);
  }
  cached = result.data;
  return cached;
}
