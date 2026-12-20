import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Realtime control channel. Browser clients connect with their JWT; the server
 * pushes commands to a specific user (`user:<id>`), a role, or everyone (`all`).
 */
@WebSocketGateway({ namespace: '/control', cors: { origin: '*' } })
export class ControlGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(ControlGateway.name);

  @WebSocketServer()
  server: Server;

  constructor(
    private jwt: JwtService,
    private config: ConfigService,
    private prisma: PrismaService,
  ) {}

  async handleConnection(client: Socket) {
    try {
      const token =
        (client.handshake.auth && (client.handshake.auth as any).token) ||
        (client.handshake.query && (client.handshake.query.token as string));
      if (!token) throw new Error('missing token');
      const payload: any = await this.jwt.verifyAsync(token, {
        secret: this.config.get<string>('JWT_SECRET') || 'dev-secret',
      });
      const user = await this.prisma.user.findUnique({ where: { id: payload.sub } });
      if (!user || !user.active) throw new Error('inactive');

      (client.data as any).user = { id: user.id, username: user.username, role: user.role, tenantId: user.tenantId };
      // Rooms are per user and per tenant only — there is deliberately no
      // server-wide room, so nothing (settings with Decodo credentials, a lock-all)
      // can ever be broadcast across tenants.
      client.join(`user:${user.id}`);
      if (user.tenantId) {
        client.join(this.tenantRoom(user.tenantId));
        client.join(this.tenantRoom(user.tenantId, user.role));
      }
      this.logger.log(`connected: ${user.username} (${user.role}${user.tenantId ? ' · tenant ' + user.tenantId : ''})`);

      // Tell the client its current lock state right away. Only USER accounts can
      // be locked (admins and the owner can't lock themselves out).
      if (user.role === 'USER') {
        const settings = user.tenantId
          ? await this.prisma.appSetting.findUnique({ where: { tenantId: user.tenantId } })
          : null;
        if (user.locked || settings?.globalLock) {
          client.emit('lock', { reason: user.locked ? 'account' : 'global' });
        }
      }
    } catch (e) {
      client.emit('unauthorized', { message: 'Invalid or missing token' });
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket) {
    const u = (client.data as any)?.user;
    if (u) this.logger.log(`disconnected: ${u.username}`);
  }

  // ---- Server -> client commands ------------------------------------------

  lockUser(userId: string, reason = 'account') {
    this.server.to(`user:${userId}`).emit('lock', { reason });
  }

  unlockUser(userId: string) {
    this.server.to(`user:${userId}`).emit('unlock', {});
  }

  // Lock-all targets one tenant's USER-role clients only — its admins keep control.
  lockAll(tenantId: string, reason = 'global') {
    this.server.to(this.tenantRoom(tenantId, 'USER')).emit('lock', { reason });
  }

  unlockAll(tenantId: string) {
    this.server.to(this.tenantRoom(tenantId, 'USER')).emit('unlock', {});
  }

  forceLogout(userId: string) {
    this.server.to(`user:${userId}`).emit('logout', {});
  }

  /**
   * Push a tenant's (decrypted) client config to that tenant's live clients only,
   * so they re-apply it. Never broadcast server-wide: it carries Decodo credentials.
   */
  settingsUpdated(config: any, tenantId: string) {
    this.server.to(this.tenantRoom(tenantId)).emit('settings:updated', config);
  }

  private tenantRoom(tenantId: string, role?: string) {
    return role ? `tenant:${tenantId}:${role}` : `tenant:${tenantId}`;
  }
}
