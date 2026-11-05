import { type ActionState, fail } from './action-state';
import { type TenantAuthContext, canManage, requireTenantAuth } from './auth/guard';

/**
 * Runs a server action that changes configuration. Checks the login and the role first, because
 * a server action is a public HTTP endpoint regardless of which page renders its form.
 */
export async function runManagerAction(
  handler: (auth: TenantAuthContext) => Promise<ActionState>,
): Promise<ActionState> {
  const auth = await requireTenantAuth();
  if (!canManage(auth.role)) {
    return fail('Only owners and admins can change this.');
  }
  return handler(auth);
}

/** Any logged-in member of the business (open/close support tickets). */
export async function runSignedInAction(
  handler: (auth: TenantAuthContext) => Promise<ActionState>,
): Promise<ActionState> {
  return handler(await requireTenantAuth());
}
