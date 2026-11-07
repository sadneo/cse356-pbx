import { randomBytes } from 'node:crypto';
import { type Database, type Tenant, eq, memberships, plans, tenants } from '@pbx/db';
import { isUniqueViolation } from './db-errors';
import { getServerEnv } from './env';
import { sipDomainFor, slugify } from './validation';

/**
 * Creates a business and makes `userId` its owner in one transaction.
 *
 * The slug (and with it the SIP domain) must be unique. The first attempt uses the plain slug of
 * the name; when that is taken a short random suffix is appended.
 */
export async function createTenantForUser(
  db: Database,
  input: { userId: string; name: string; timezone: string },
): Promise<Tenant> {
  const domainSuffix = getServerEnv().NEXT_PUBLIC_SIP_DOMAIN_SUFFIX;
  const base = slugify(input.name);
  const [defaultPlan] = await db
    .select({ id: plans.id })
    .from(plans)
    .where(eq(plans.isDefault, true))
    .limit(1);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const slug = attempt === 0 ? base : `${base.slice(0, 24)}-${randomBytes(2).toString('hex')}`;
    try {
      return await db.transaction(async (tx) => {
        const [tenant] = await tx
          .insert(tenants)
          .values({
            name: input.name,
            slug,
            sipDomain: sipDomainFor(slug, domainSuffix),
            timezone: input.timezone,
            planId: defaultPlan?.id,
            status: 'active',
          })
          .returning();
        if (!tenant) throw new Error('Tenant insert returned no row');
        await tx
          .insert(memberships)
          .values({ userId: input.userId, tenantId: tenant.id, role: 'owner' });
        return tenant;
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  throw new Error('Could not find a free slug for the business');
}
