import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { AuthService } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { JwtAuthGuard } from './jwt-auth.guard';
import { CurrentUser, AuthUser } from '../common/current-user.decorator';
import { ClientIp } from '../common/client-ip.decorator';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';

@Controller('auth')
export class AuthController {
  constructor(private auth: AuthService, private prisma: PrismaService, private audit: AuditService) {}

  // Throttle brute-force / credential-stuffing: max 5 attempts per minute per IP.
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @UseGuards(ThrottlerGuard)
  @Post('login')
  async login(@Body() dto: LoginDto, @ClientIp() ip: string) {
    try {
      const result = await this.auth.login(dto.username, dto.password);
      await this.audit.record({
        action: 'LOGIN_SUCCESS',
        actorId: result.user.id,
        actorName: result.user.username,
        tenantId: result.user.tenantId,
        ip,
      });
      return result;
    } catch (e) {
      // File the failure under the account's tenant (if the username exists) so
      // that tenant's admin sees attempts against their own users.
      const known = await this.prisma.user
        .findUnique({ where: { username: dto.username }, select: { tenantId: true } })
        .catch(() => null);
      await this.audit.record({
        action: 'LOGIN_FAILURE',
        actorName: dto.username,
        detail: 'Invalid credentials or inactive account',
        tenantId: known?.tenantId ?? null,
        ip,
      });
      throw e;
    }
  }

  /**
   * Any signed-in account (owner, admin or user) changes its own password.
   * Needs the current password; throttled like login so a stolen session can't
   * brute-force it.
   */
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @UseGuards(JwtAuthGuard, ThrottlerGuard)
  @Post('change-password')
  async changePassword(@CurrentUser() user: AuthUser, @Body() dto: ChangePasswordDto, @ClientIp() ip: string) {
    try {
      await this.auth.changePassword(user.id, dto.currentPassword, dto.newPassword);
    } catch (e) {
      await this.audit.record({
        action: 'PASSWORD_CHANGE_FAILED', actorId: user.id, actorName: user.username,
        targetType: 'USER', targetId: user.id, detail: 'Own password change refused', tenantId: user.tenantId, ip,
      });
      throw e;
    }
    await this.audit.record({
      action: 'PASSWORD_CHANGE', actorId: user.id, actorName: user.username,
      targetType: 'USER', targetId: user.id, detail: 'Changed own password', tenantId: user.tenantId, ip,
    });
    return { ok: true };
  }

  @UseGuards(JwtAuthGuard)
  @Get('me')
  async me(@CurrentUser() user: AuthUser) {
    const fresh = await this.prisma.user.findUnique({ where: { id: user.id }, include: { tenant: true } });
    return {
      id: user.id,
      username: user.username,
      role: user.role,
      locked: fresh?.locked ?? false,
      tenantId: fresh?.tenantId ?? null,
      tenantName: fresh?.tenant?.name ?? null,
    };
  }
}
