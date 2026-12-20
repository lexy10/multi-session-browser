import { BadRequestException, Controller, NotFoundException, Param, Post, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../common/roles.guard';
import { Roles } from '../common/roles.decorator';
import { CurrentUser, AuthUser } from '../common/current-user.decorator';
import { ClientIp } from '../common/client-ip.decorator';
import { requireTenant } from '../common/tenant';
import { PrismaService } from '../prisma/prisma.service';
import { ControlGateway } from '../realtime/control.gateway';
import { AuditService } from '../audit/audit.service';
import { SettingsService } from '../settings/settings.service';

/** Remote control of a tenant's own clients. Every target must be in the actor's tenant. */
@Controller('control')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
export class ControlController {
  constructor(
    private prisma: PrismaService,
    private control: ControlGateway,
    private audit: AuditService,
    private settings: SettingsService,
  ) {}

  /** A user of the actor's own tenant, or 404 (other tenants' users are invisible). */
  private async ownUser(userId: string, tenantId: string) {
    const user = await this.prisma.user.findFirst({ where: { id: userId, tenantId } });
    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  @Post('lock/:userId')
  async lock(@Param('userId') userId: string, @CurrentUser() actor: AuthUser, @ClientIp() ip: string) {
    const tenantId = requireTenant(actor);
    const user = await this.ownUser(userId, tenantId);
    if (user.role === 'ADMIN') throw new BadRequestException('Admins cannot be locked');
    await this.prisma.user.update({ where: { id: userId }, data: { locked: true } });
    this.control.lockUser(userId);
    await this.audit.record({
      action: 'LOCK', actorId: actor.id, actorName: actor.username,
      targetType: 'USER', targetId: userId, detail: `Locked "${user.username}"`, tenantId, ip,
    });
    return { ok: true };
  }

  @Post('unlock/:userId')
  async unlock(@Param('userId') userId: string, @CurrentUser() actor: AuthUser, @ClientIp() ip: string) {
    const tenantId = requireTenant(actor);
    const user = await this.ownUser(userId, tenantId);
    await this.prisma.user.update({ where: { id: userId }, data: { locked: false } });
    this.control.unlockUser(userId);
    await this.audit.record({
      action: 'UNLOCK', actorId: actor.id, actorName: actor.username,
      targetType: 'USER', targetId: userId, detail: `Unlocked "${user.username}"`, tenantId, ip,
    });
    return { ok: true };
  }

  @Post('lock-all')
  async lockAll(@CurrentUser() actor: AuthUser, @ClientIp() ip: string) {
    const tenantId = requireTenant(actor);
    await this.settings.setGlobalLock(tenantId, true);
    await this.audit.record({
      action: 'LOCK_ALL', actorId: actor.id, actorName: actor.username,
      targetType: 'CLIENTS', detail: "Locked all of this tenant's non-admin clients", tenantId, ip,
    });
    return { ok: true };
  }

  @Post('unlock-all')
  async unlockAll(@CurrentUser() actor: AuthUser, @ClientIp() ip: string) {
    const tenantId = requireTenant(actor);
    await this.settings.setGlobalLock(tenantId, false);
    await this.audit.record({
      action: 'UNLOCK_ALL', actorId: actor.id, actorName: actor.username,
      targetType: 'CLIENTS', detail: "Unlocked all of this tenant's clients", tenantId, ip,
    });
    return { ok: true };
  }

  @Post('logout/:userId')
  async logout(@Param('userId') userId: string, @CurrentUser() actor: AuthUser, @ClientIp() ip: string) {
    const tenantId = requireTenant(actor);
    const user = await this.ownUser(userId, tenantId);
    this.control.forceLogout(userId);
    await this.audit.record({
      action: 'FORCE_LOGOUT', actorId: actor.id, actorName: actor.username,
      targetType: 'USER', targetId: userId, detail: `Forced logout of "${user.username}"`, tenantId, ip,
    });
    return { ok: true };
  }
}
