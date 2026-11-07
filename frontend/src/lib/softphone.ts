import { and, asc, eq, extensions, getDatabase, phoneNumbers } from "@pbx/db";

/** Extensions and numbers the browser phone can register as and dial. */
export async function loadSoftphoneDirectory(tenantId: string) {
  const db = getDatabase();
  const [staff, numbers] = await Promise.all([
    db
      .select({
        number: extensions.number,
        displayName: extensions.displayName,
        sipUsername: extensions.sipUsername,
      })
      .from(extensions)
      .where(and(eq(extensions.tenantId, tenantId), eq(extensions.enabled, true)))
      .orderBy(asc(extensions.number)),
    db
      .select({ e164: phoneNumbers.e164 })
      .from(phoneNumbers)
      .where(eq(phoneNumbers.tenantId, tenantId))
      .orderBy(asc(phoneNumbers.e164)),
  ]);
  return {
    extensions: staff,
    numbers: numbers.map((number) => number.e164),
    wsUrl: process.env.NEXT_PUBLIC_SIP_WS_URL ?? "ws://localhost:8080",
    stunUrl: process.env.NEXT_PUBLIC_STUN_URL || undefined,
  };
}
