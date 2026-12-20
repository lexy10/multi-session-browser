import { Body, Controller, Get, Param, Patch, Post, Put, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../common/roles.guard';
import { Roles } from '../common/roles.decorator';
import { CurrentUser, AuthUser } from '../common/current-user.decorator';
import { ClientIp } from '../common/client-ip.decorator';
import { AuditService } from '../audit/audit.service';
import { ControlGateway } from '../realtime/control.gateway';
import { SettingsService, summarizeSettings } from '../settings/settings.service';
import { UpdateSettingsDto } from '../settings/dto/update-settings.dto';
import { TenantsService } from './tenants.service';
import { AddTenantAdminDto, CreateTenantDto, UpdateTenantAdminDto } from './dto/tenant.dto';

/**
 * Owner-only tenant management. Owner actions are filed in the audit trail under
 * the affected tenant, so that tenant's admins can see what the owner changed.
 */
@Controller('tenants')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.OWNER)
export class TenantsController {
  constructor(
    private tenants: TenantsService,
    private settings: SettingsService,
    private control: ControlGateway,
    private audit: AuditService,
  ) {}

  @Get()
  list() {
    return this.tenants.list();
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.tenants.get(id);
  }

  @Post()
  async create(@Body() dto: CreateTenantDto, @CurrentUser() actor: AuthUser, @ClientIp() ip: string) {
    const t = await this.tenants.create(dto);
    await this.audit.record({
      action: 'TENANT_CREATE', actorId: actor.id, actorName: actor.username,
      targetType: 'TENANT', targetId: t.id,
      detail: `Created tenant "${t.name}" with admin "${dto.adminUsername.trim()}"`,
      tenantId: t.id, ip,
    });
    return t;
  }

  /** The tenant's Aviary (admin view — never the raw password). */
  @Get(':id/settings')
  async getSettings(@Param('id') id: string) {
    await this.tenants.get(id);
    return this.settings.getForAdmin(id);
  }

  /** Set a tenant's Aviary; pushed live to that tenant's clients only. */
  @Put(':id/settings')
  async updateSettings(
    @Param('id') id: string,
    @Body() dto: UpdateSettingsDto,
    @CurrentUser() actor: AuthUser,
    @ClientIp() ip: string,
  ) {
    const t = await this.tenants.get(id);
    const view = await this.settings.update(id, dto);
    await this.audit.record({
      action: 'SETTINGS_UPDATE', actorId: actor.id, actorName: actor.username,
      targetType: 'SETTINGS', targetId: id,
      detail: `[owner → ${t.name}] ${summarizeSettings(dto)}`,
      tenantId: id, ip,
    });
    return view;
  }

  @Post(':id/admins')
  async addAdmin(
    @Param('id') id: string,
    @Body() dto: AddTenantAdminDto,
    @CurrentUser() actor: AuthUser,
    @ClientIp() ip: string,
  ) {
    const admin = await this.tenants.addAdmin(id, dto);
    await this.audit.record({
      action: 'USER_CREATE', actorId: actor.id, actorName: actor.username,
      targetType: 'USER', targetId: admin.id,
      detail: `[owner] Added admin "${admin.username}"`,
      tenantId: id, ip,
    });
    return admin;
  }

  @Patch(':id/admins/:userId')
  async updateAdmin(
    @Param('id') id: string,
    @Param('userId') userId: string,
    @Body() dto: UpdateTenantAdminDto,
    @CurrentUser() actor: AuthUser,
    @ClientIp() ip: string,
  ) {
    const admin = await this.tenants.updateAdmin(id, userId, dto);
    if (dto.active === false) this.control.forceLogout(userId);
    const parts: string[] = [];
    if (dto.password) parts.push('password reset');
    if (dto.active !== undefined) parts.push(dto.active ? 'enabled' : 'disabled');
    await this.audit.record({
      action: 'USER_UPDATE', actorId: actor.id, actorName: actor.username,
      targetType: 'USER', targetId: userId,
      detail: `[owner] Updated admin "${admin.username}": ${parts.join(', ') || 'no changes'}`,
      tenantId: id, ip,
    });
    return admin;
  }
}
