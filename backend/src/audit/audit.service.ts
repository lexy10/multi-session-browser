import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export interface AuditEntry {
  action: string;
  actorId?: string | null;
  actorName?: string;
  targetType?: string | null;
  targetId?: string | null;
  detail?: string;
  ip?: string;
  /** Tenant the event belongs to; null/omitted = owner/system-level. */
  tenantId?: string | null;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger('Audit');

  constructor(private prisma: PrismaService) {}

  /**
   * Record a security-relevant event. Never throws — auditing must not break the
   * request it is auditing; a write failure is logged and swallowed.
   */
  async record(entry: AuditEntry): Promise<void> {
    try {
      await this.prisma.auditLog.create({
        data: {
          action: entry.action,
          actorId: entry.actorId ?? null,
          actorName: entry.actorName ?? '',
          targetType: entry.targetType ?? null,
          targetId: entry.targetId ?? null,
          detail: entry.detail ?? '',
          ip: entry.ip ?? '',
          tenantId: entry.tenantId ?? null,
        },
      });
    } catch (e) {
      this.logger.warn(`Failed to write audit log (${entry.action}): ${(e as Error).message}`);
    }
  }

  /**
   * Paginated, newest-first list for the admin console.
   * `tenantId` undefined = every tenant (owner view); a string = that tenant only.
   * Each item carries `tenantName` so the owner's view can label rows.
   */
  async list({
    page = 1,
    limit = 50,
    action = '',
    q = '',
    tenantId,
  }: { page?: number; limit?: number; action?: string; q?: string; tenantId?: string }) {
    const take = Math.min(Math.max(limit, 1), 200);
    const skip = (Math.max(page, 1) - 1) * take;
    const where: any = {};
    if (tenantId !== undefined) where.tenantId = tenantId;
    if (action) where.action = action;
    if (q) {
      where.OR = [
        { actorName: { contains: q, mode: 'insensitive' } },
        { detail: { contains: q, mode: 'insensitive' } },
        { ip: { contains: q, mode: 'insensitive' } },
      ];
    }
    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
      this.prisma.auditLog.count({ where }),
    ]);
    // Label rows with their tenant's name (audit rows keep a plain tenantId, no FK,
    // so the trail survives even if a tenant is ever removed).
    const ids = [...new Set(rows.map((r) => r.tenantId).filter(Boolean) as string[])];
    const tenants = ids.length
      ? await this.prisma.tenant.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })
      : [];
    const nameOf = new Map(tenants.map((t) => [t.id, t.name]));
    const items = rows.map((r) => ({ ...r, tenantName: r.tenantId ? nameOf.get(r.tenantId) ?? null : null }));
    return { items, total, page: Math.max(page, 1), pages: Math.max(Math.ceil(total / take), 1) };
  }
}
