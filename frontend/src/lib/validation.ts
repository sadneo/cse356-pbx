import { toE164 } from '@pbx/db/phone';
import { z } from 'zod';

/** True for names the Intl API knows, for example "America/New_York". */
export function isValidTimezone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Reads a text field from a form; missing fields and file uploads become an empty string. */
export function formString(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value : '';
}

export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email('Enter a valid email address')
  .max(254);

export const passwordSchema = z
  .string()
  .min(10, 'Use at least 10 characters')
  .max(200, 'Use at most 200 characters');

export const personNameSchema = z.string().trim().min(1, 'Enter your name').max(80);

export const businessNameSchema = z
  .string()
  .trim()
  .min(2, 'Enter the business name')
  .max(80, 'Use at most 80 characters');

export const timezoneSchema = z
  .string()
  .trim()
  .refine(isValidTimezone, 'Unknown time zone, use a name such as America/New_York');

/** Internal extension numbers: short enough to dial, long enough to be distinct from "0". */
export const extensionNumberSchema = z
  .string()
  .trim()
  .regex(/^[0-9]{2,6}$/, 'Use 2 to 6 digits');

export const displayNameSchema = z.string().trim().min(1, 'Enter a name').max(60);

/** A business phone number, normalized to the "+digits" form used everywhere else. */
export const phoneNumberSchema = z.string().transform((value, ctx) => {
  const e164 = toE164(value);
  if (!e164) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Enter 7 to 15 digits, for example +1 555 123 4567',
    });
    return z.NEVER;
  }
  return e164;
});

export const phoneLabelSchema = z.string().trim().max(60, 'Use at most 60 characters');

export const uuidSchema = z.string().uuid();

/** Lower-case ASCII slug for URLs and SIP domains: letters, digits and single hyphens. */
export function slugify(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30)
    .replace(/-+$/g, '');
  return slug.length >= 3 ? slug : 'business';
}

/** SIP domain (and digest realm) of a tenant. */
export function sipDomainFor(slug: string, suffix: string): string {
  return `${slug}.${suffix}`;
}
