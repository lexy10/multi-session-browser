import { ForbiddenException } from '@nestjs/common';
import { AuthUser } from './current-user.decorator';

/**
 * The acting account's tenant id. Tenant-scoped endpoints must never run with a
 * missing tenant (that would match nothing at best, everything at worst), so an
 * account without one is refused outright — fail closed.
 */
export function requireTenant(actor: AuthUser): string {
  if (!actor || !actor.tenantId) throw new ForbiddenException('This account is not part of a tenant');
  return actor.tenantId;
}
