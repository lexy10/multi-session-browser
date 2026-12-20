import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../common/roles.guard';
import { Roles } from '../common/roles.decorator';
import { CurrentUser, AuthUser } from '../common/current-user.decorator';
import { AuditService } from './audit.service';

@Controller('audit')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.OWNER)
export class AuditController {
  constructor(private audit: AuditService) {}

  /**
   * Tenant admins see only their own tenant's trail. The owner sees every tenant,
   * optionally narrowed with ?tenantId=.
   */
  @Get()
  list(
    @CurrentUser() actor: AuthUser,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('action') action?: string,
    @Query('q') q?: string,
    @Query('tenantId') tenantId?: string,
  ) {
    const scope = actor.role === 'OWNER' ? tenantId || undefined : actor.tenantId || '__none__';
    return this.audit.list({
      page: parseInt(page || '1', 10),
      limit: parseInt(limit || '50', 10),
      action: action || '',
      q: q || '',
      tenantId: scope,
    });
  }
}
