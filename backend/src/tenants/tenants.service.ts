import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { Role } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AddTenantAdminDto, CreateTenantDto, UpdateTenantAdminDto } from './dto/tenant.dto';

const adminSelect = { id: true, username: true, active: true, locked: true, createdAt: true };

/** Owner-level tenant management. */
@Injectable()
export class TenantsService {
  constructor(private prisma: PrismaService) {}

  /** Every tenant with its admins, account count and Aviary status (never the password). */
  async list() {
    const tenants = await this.prisma.tenant.findMany({
      orderBy: { createdAt: 'asc' },
      include: {
        settings: true,
        users: { where: { role: Role.ADMIN }, select: adminSelect, orderBy: { createdAt: 'asc' } },
        _count: { select: { users: true } },
      },
    });
    return tenants.map((t) => this.summary(t));
  }

  async get(id: string) {
    const t = await this.prisma.tenant.findUnique({
      where: { id },
      include: {
        settings: true,
        users: { where: { role: Role.ADMIN }, select: adminSelect, orderBy: { createdAt: 'asc' } },
        _count: { select: { users: true } },
      },
    });
    if (!t) throw new NotFoundException('Tenant not found');
    return this.summary(t);
  }

  /** Create a tenant + its first admin + an empty settings row, atomically. */
  async create(dto: CreateTenantDto) {
    const name = dto.name.trim();
    const username = dto.adminUsername.trim();
    if (await this.prisma.tenant.findUnique({ where: { name } })) {
      throw new BadRequestException('A tenant with that name already exists');
    }
    if (await this.prisma.user.findUnique({ where: { username } })) {
      throw new BadRequestException('Username already taken');
    }
    const passwordHash = await bcrypt.hash(dto.adminPassword, 12);
    const tenant = await this.prisma.$transaction(async (tx) => {
      const t = await tx.tenant.create({ data: { name } });
      await tx.appSetting.create({ data: { tenantId: t.id } });
      await tx.user.create({ data: { username, passwordHash, role: Role.ADMIN, active: true, tenantId: t.id } });
      return t;
    });
    return this.get(tenant.id);
  }

  async addAdmin(tenantId: string, dto: AddTenantAdminDto) {
    await this.get(tenantId);
    const username = dto.username.trim();
    if (await this.prisma.user.findUnique({ where: { username } })) {
      throw new BadRequestException('Username already taken');
    }
    const passwordHash = await bcrypt.hash(dto.password, 12);
    return this.prisma.user.create({
      data: { username, passwordHash, role: Role.ADMIN, active: true, tenantId },
      select: adminSelect,
    });
  }

  /** An ADMIN of this tenant, or 404. */
  async adminOf(tenantId: string, userId: string) {
    const u = await this.prisma.user.findFirst({ where: { id: userId, tenantId, role: Role.ADMIN } });
    if (!u) throw new NotFoundException('Admin not found in this tenant');
    return u;
  }

  async updateAdmin(tenantId: string, userId: string, dto: UpdateTenantAdminDto) {
    await this.adminOf(tenantId, userId);
    if (dto.active === false) {
      const activeAdmins = await this.prisma.user.count({ where: { tenantId, role: Role.ADMIN, active: true } });
      if (activeAdmins <= 1) throw new BadRequestException("Can't disable the tenant's last active admin");
    }
    const data: any = {};
    if (dto.password) data.passwordHash = await bcrypt.hash(dto.password, 12);
    if (dto.active !== undefined) data.active = dto.active;
    return this.prisma.user.update({ where: { id: userId }, data, select: adminSelect });
  }

  private summary(t: any) {
    const s = t.settings;
    return {
      id: t.id,
      name: t.name,
      createdAt: t.createdAt,
      accountCount: t._count?.users ?? 0,
      admins: t.users ?? [],
      aviary: {
        configured: Boolean(s && s.decodoUsername && s.decodoPasswordEnc),
        username: s?.decodoUsername ?? '',
        endpoint: s?.endpoint ?? '',
        autoCountry: s?.autoCountry ?? '',
        autoCity: s?.autoCity ?? '',
        globalLock: Boolean(s?.globalLock),
      },
    };
  }
}
