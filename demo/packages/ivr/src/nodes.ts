import { z } from 'zod';

/** Version of the stored flow JSON format. Bump when the shape changes incompatibly. */
export const IVR_SCHEMA_VERSION = 1 as const;

/** DTMF keys a caller can press. */
export const DIGIT_VALUES = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '#'] as const;
export const digitSchema = z.enum(DIGIT_VALUES);
export type Digit = z.infer<typeof digitSchema>;

/** Sounds that need no uploaded file. They are synthesized by FreeSWITCH (tone_stream). */
export const BUILTIN_SOUNDS = ['beep', 'chime', 'ringback', 'silence'] as const;
export type BuiltinSound = (typeof BUILTIN_SOUNDS)[number];

/** Reference to something playable: an uploaded asset or a built-in tone. */
export const audioRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('asset'), assetId: z.string().uuid() }),
  z.object({ kind: z.literal('builtin'), name: z.enum(BUILTIN_SOUNDS) }),
]);
export type AudioRef = z.infer<typeof audioRefSchema>;

/** Node ids become part of dialplan destinations, so they are restricted to a safe alphabet. */
export const nodeIdSchema = z
  .string()
  .min(1)
  .max(40)
  .regex(/^[A-Za-z0-9_-]+$/, 'Use only letters, digits, "_" and "-"');

/** Internal extension number dialed inside a tenant, for example "101". */
export const extensionNumberSchema = z
  .string()
  .regex(/^[0-9]{1,16}$/, 'Extensions contain 1 to 16 digits');

/** Number outside the tenant (E.164 style, optional leading +). */
export const externalNumberSchema = z
  .string()
  .regex(/^\+?[0-9]{3,20}$/, 'Use digits only with an optional leading +');

/** Mailbox label used when storing voicemail. Interpolated into a command line, so keep it strict. */
export const mailboxSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,32}$/, 'Use letters, digits, "_" and "-"');

const labelSchema = z.string().max(80).optional();

export const WEEK_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export const weekDaySchema = z.enum(WEEK_DAYS);
export type WeekDay = z.infer<typeof weekDaySchema>;

/** "HH:MM" in 24 hour time; "24:00" is allowed as an end-of-day closing time. */
export const timeOfDaySchema = z
  .string()
  .regex(/^(?:([01]\d|2[0-3]):[0-5]\d|24:00)$/, 'Use 24 hour time such as 09:00');

/** Prompts the caller with a menu and branches on the pressed digit. */
export const menuNodeSchema = z.object({
  type: z.literal('menu'),
  id: nodeIdSchema,
  label: labelSchema,
  prompt: audioRefSchema,
  /** Played after an invalid key press. Defaults to a short beep. */
  invalidPrompt: audioRefSchema.optional(),
  /** How long to wait for a key press per attempt. */
  timeoutMs: z.number().int().min(1000).max(30000).default(5000),
  /** Attempts before giving up (timeouts and invalid keys both count). */
  maxAttempts: z.number().int().min(1).max(5).default(3),
  options: z
    .array(z.object({ digit: digitSchema, next: nodeIdSchema }))
    .min(1)
    .max(12),
  /** Where to go when the caller never chooses a valid option. Hangs up when omitted. */
  onTimeout: nodeIdSchema.optional(),
});

/** Plays a prompt and continues. */
export const playNodeSchema = z.object({
  type: z.literal('play'),
  id: nodeIdSchema,
  label: labelSchema,
  audio: audioRefSchema,
  next: nodeIdSchema.optional(),
});

/** Connects the caller to one extension or an external number. */
export const transferNodeSchema = z.object({
  type: z.literal('transfer'),
  id: nodeIdSchema,
  label: labelSchema,
  target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('extension'), extension: extensionNumberSchema }),
    z.object({ kind: z.literal('external'), number: externalNumberSchema }),
  ]),
  ringTimeoutSec: z.number().int().min(5).max(120).default(25),
  /** Used when nobody answers or the target is busy/offline. */
  onNoAnswer: nodeIdSchema.optional(),
});

/** Rings several extensions at once or one after another. */
export const ringGroupNodeSchema = z.object({
  type: z.literal('ringGroup'),
  id: nodeIdSchema,
  label: labelSchema,
  extensions: z.array(extensionNumberSchema).min(1).max(20),
  strategy: z.enum(['simultaneous', 'sequential']).default('simultaneous'),
  ringTimeoutSec: z.number().int().min(5).max(120).default(25),
  onNoAnswer: nodeIdSchema.optional(),
});

/** Keeps the caller on hold with music for a while, then continues. */
export const holdNodeSchema = z.object({
  type: z.literal('hold'),
  id: nodeIdSchema,
  label: labelSchema,
  /** Optional announcement before the music starts, for example "please hold". */
  announce: audioRefSchema.optional(),
  durationSec: z.number().int().min(1).max(600).default(20),
  next: nodeIdSchema,
});

/** Records a message from the caller. */
export const voicemailNodeSchema = z.object({
  type: z.literal('voicemail'),
  id: nodeIdSchema,
  label: labelSchema,
  greeting: audioRefSchema.optional(),
  mailbox: mailboxSchema.default('general'),
  maxSeconds: z.number().int().min(5).max(300).default(120),
});

/** Branches on the tenant's opening hours. */
export const hoursNodeSchema = z.object({
  type: z.literal('hours'),
  id: nodeIdSchema,
  label: labelSchema,
  /** IANA time zone, for example "America/New_York". */
  timezone: z.string().min(1).max(64),
  windows: z
    .array(
      z.object({
        days: z.array(weekDaySchema).min(1).max(7),
        open: timeOfDaySchema,
        close: timeOfDaySchema,
      }),
    )
    .min(1)
    .max(14),
  open: nodeIdSchema,
  closed: nodeIdSchema,
});

/** Ends the call. */
export const hangupNodeSchema = z.object({
  type: z.literal('hangup'),
  id: nodeIdSchema,
  label: labelSchema,
  cause: z.enum(['NORMAL_CLEARING', 'USER_BUSY', 'CALL_REJECTED']).default('NORMAL_CLEARING'),
});

export const flowNodeSchema = z.discriminatedUnion('type', [
  menuNodeSchema,
  playNodeSchema,
  transferNodeSchema,
  ringGroupNodeSchema,
  holdNodeSchema,
  voicemailNodeSchema,
  hoursNodeSchema,
  hangupNodeSchema,
]);

export type MenuNode = z.infer<typeof menuNodeSchema>;
export type PlayNode = z.infer<typeof playNodeSchema>;
export type TransferNode = z.infer<typeof transferNodeSchema>;
export type RingGroupNode = z.infer<typeof ringGroupNodeSchema>;
export type HoldNode = z.infer<typeof holdNodeSchema>;
export type VoicemailNode = z.infer<typeof voicemailNodeSchema>;
export type HoursNode = z.infer<typeof hoursNodeSchema>;
export type HangupNode = z.infer<typeof hangupNodeSchema>;
export type FlowNode = z.infer<typeof flowNodeSchema>;
export type FlowNodeType = FlowNode['type'];
