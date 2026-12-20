import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CryptoService } from '../crypto/crypto.service';
import { ControlGateway } from '../realtime/control.gateway';
import { UpdateSettingsDto } from './dto/update-settings.dto';

/** Client config for an account with no tenant (the OWNER): no proxy. */
const NO_PROXY = {
  endpoint: '',
  username: '',
  password: '',
  sessionDuration: 30,
  dataSaver: 'balanced',
  autoCountry: '',
  autoCity: '',
  globalLock: false,
};

/**
 * Per-tenant settings (Decodo config + the tenant's lock-all switch). Every
 * admin and user of a tenant receives that tenant's settings.
 */
@Injectable()
export class SettingsService {
  constructor(
    private prisma: PrismaService,
    private crypto: CryptoService,
    private control: ControlGateway,
  ) {}

  private row(tenantId: string) {
    return this.prisma.appSetting.upsert({
      where: { tenantId },
      update: {},
      create: { tenantId },
    });
  }

  /** Full config the browser needs to configure proxying (includes decrypted password). */
  async getForClient(tenantId: string | null) {
    if (!tenantId) return { ...NO_PROXY };
    const s = await this.row(tenantId);
    return {
      endpoint: s.endpoint,
      username: s.decodoUsername,
      password: this.crypto.decrypt(s.decodoPasswordEnc),
      sessionDuration: s.sessionDuration,
      dataSaver: s.dataSaver,
      autoCountry: s.autoCountry,
      autoCity: s.autoCity,
      globalLock: s.globalLock,
    };
  }

  /** Admin display view — never returns the raw password. Includes tenant context for the console. */
  async getForAdmin(tenantId: string) {
    const [s, tenant, accounts] = await Promise.all([
      this.row(tenantId),
      this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { id: true, name: true } }),
      this.prisma.user.count({ where: { tenantId } }),
    ]);
    return {
      tenantId,
      tenantName: tenant?.name ?? null,
      accountCount: accounts,
      endpoint: s.endpoint,
      username: s.decodoUsername,
      hasPassword: Boolean(s.decodoPasswordEnc),
      sessionDuration: s.sessionDuration,
      dataSaver: s.dataSaver,
      autoCountry: s.autoCountry,
      autoCity: s.autoCity,
      globalLock: s.globalLock,
      updatedAt: s.updatedAt,
    };
  }

  /**
   * Save a tenant's settings, then push the new config to that tenant's live
   * clients only, and apply a lock-all toggle to that tenant only.
   */
  async update(tenantId: string, dto: UpdateSettingsDto) {
    await this.row(tenantId);
    const data: any = {};
    if (dto.decodoUsername !== undefined) data.decodoUsername = dto.decodoUsername.trim();
    if (dto.decodoPassword) data.decodoPasswordEnc = this.crypto.encrypt(dto.decodoPassword);
    if (dto.endpoint !== undefined) data.endpoint = dto.endpoint.trim();
    if (dto.sessionDuration !== undefined) data.sessionDuration = dto.sessionDuration;
    if (dto.dataSaver !== undefined) data.dataSaver = dto.dataSaver;
    if (dto.autoCountry !== undefined) data.autoCountry = dto.autoCountry.trim().toLowerCase();
    if (dto.autoCity !== undefined) data.autoCity = dto.autoCity.trim().toLowerCase();
    if (dto.globalLock !== undefined) data.globalLock = dto.globalLock;
    await this.prisma.appSetting.update({ where: { tenantId }, data });

    this.control.settingsUpdated(await this.getForClient(tenantId), tenantId);
    if (dto.globalLock === true) this.control.lockAll(tenantId);
    if (dto.globalLock === false) this.control.unlockAll(tenantId);
    return this.getForAdmin(tenantId);
  }

  /** Flip a tenant's lock-all switch (used by the control endpoints). */
  async setGlobalLock(tenantId: string, on: boolean) {
    await this.row(tenantId);
    await this.prisma.appSetting.update({ where: { tenantId }, data: { globalLock: on } });
    if (on) this.control.lockAll(tenantId);
    else this.control.unlockAll(tenantId);
  }
}

/** Human-readable summary of a settings change for the audit trail (secret masked). */
export function summarizeSettings(dto: UpdateSettingsDto): string {
  const parts: string[] = [];
  if (dto.decodoUsername !== undefined) parts.push(`username="${dto.decodoUsername}"`);
  if (dto.decodoPassword) parts.push('password changed');
  if (dto.endpoint !== undefined) parts.push(`endpoint=${dto.endpoint}`);
  if (dto.sessionDuration !== undefined) parts.push(`session=${dto.sessionDuration}m`);
  if (dto.dataSaver !== undefined) parts.push(`dataSaver=${dto.dataSaver}`);
  if (dto.autoCountry !== undefined) parts.push(`country=${dto.autoCountry || 'default'}`);
  if (dto.autoCity !== undefined) parts.push(`city=${dto.autoCity || 'default'}`);
  if (dto.globalLock !== undefined) parts.push(dto.globalLock ? 'lock-all ON' : 'lock-all OFF');
  return parts.length ? parts.join(', ') : 'no changes';
}
