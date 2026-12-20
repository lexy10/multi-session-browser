import { Body, Controller, ForbiddenException, Get, Put, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../common/roles.guard';
import { Roles } from '../common/roles.decorator';
import { CurrentUser, AuthUser } from '../common/current-user.decorator';
import { ClientIp } from '../common/client-ip.decorator';
import { SettingsService, summarizeSettings } from './settings.service';
import { UpdateSettingsDto } from './dto/update-settings.dto';
import { AuditService } from '../audit/audit.service';

@Controller('settings')
@UseGuards(JwtAuthGuard)
export class SettingsController {
  constructor(private settings: SettingsService, private audit: AuditService) {}

  /**
   * Any authenticated client (the browser) fetches the config it needs to run:
   * its own tenant's settings. The owner has no tenant, so gets no proxy.
   */
  @Get('effective')
  effective(@CurrentUser() actor: AuthUser) {
    return this.settings.getForClient(actor.tenantId);
  }

  /** Tenant admin: their own tenant's settings (no raw password). */
  @Get()
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  get(@CurrentUser() actor: AuthUser) {
    return this.settings.getForAdmin(this.tenantOf(actor));
  }

  /** Tenant admin: update their own tenant's settings; pushed to that tenant only. */
  @Put()
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN)
  async update(@Body() dto: UpdateSettingsDto, @CurrentUser() actor: AuthUser, @ClientIp() ip: string) {
    const tenantId = this.tenantOf(actor);
    const view = await this.settings.update(tenantId, dto);
    await this.audit.record({
      action: 'SETTINGS_UPDATE',
      actorId: actor.id,
      actorName: actor.username,
      targetType: 'SETTINGS',
      targetId: tenantId,
      detail: summarizeSettings(dto),
      tenantId,
      ip,
    });
    return view;
  }

  private tenantOf(actor: AuthUser): string {
    if (!actor.tenantId) throw new ForbiddenException('This account is not part of a tenant');
    return actor.tenantId;
  }
}
