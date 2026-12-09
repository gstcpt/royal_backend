import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { PrismaService } from '../../../database/prisma.service';
import { getJwtAccessSecret } from '../../../common/utils/security.util';
import { SystemRole, UserJwtPayload } from '@royal/shared-types';

interface CachedSessionEntry {
  expiresAtMs: number;
  cacheUntilMs: number;
  lastDbWriteMs: number;
  userId: string;
}

interface CachedRbacEntry {
  roles: string[];
  permissions: string[];
  warehouseId: string | null;
  posId: string | null;
  cacheUntilMs: number;
}

const sessionValidationCache = new Map<string, CachedSessionEntry>();
const userRbacCache = new Map<string, CachedRbacEntry>();
const SESSION_CACHE_TTL_MS = 15_000;
const RBAC_CACHE_TTL_MS = 10_000;
const LAST_ACTIVE_DEBOUNCE_MS = 5 * 60_000;

export function invalidateSessionCache(sessionId?: string) {
  if (sessionId) {
    sessionValidationCache.delete(sessionId);
  }
}

export function invalidateUserSessionCache(userId?: string) {
  if (!userId) return;
  userRbacCache.delete(userId);
  for (const [sid, entry] of sessionValidationCache.entries()) {
    if (entry.userId === userId) {
      sessionValidationCache.delete(sid);
    }
  }
}

export function invalidateAllRbacCaches() {
  sessionValidationCache.clear();
  userRbacCache.clear();
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([
        ExtractJwt.fromAuthHeaderAsBearerToken(),
        (request: Request) => {
          return request?.cookies?.royal_access_token || null;
        },
      ]),
      ignoreExpiration: false,
      secretOrKey: getJwtAccessSecret(configService),
    });
  }

  private async resolveLiveRbac(userId: string): Promise<Omit<CachedRbacEntry, 'cacheUntilMs'> | null> {
    const now = Date.now();
    const cachedRbac = userRbacCache.get(userId);
    if (cachedRbac && now < cachedRbac.cacheUntilMs) {
      return {
        roles: cachedRbac.roles,
        permissions: cachedRbac.permissions,
        warehouseId: cachedRbac.warehouseId,
        posId: cachedRbac.posId,
      };
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        userRoles: {
          include: {
            warehouse: { select: { id: true } },
            pos: { select: { id: true } },
            role: {
              include: {
                rolePermissions: {
                  include: { permission: true },
                },
              },
            },
          },
        },
        userPermissions: {
          include: { permission: true },
        },
      },
    });

    if (!user) return null;

    const roles = Array.from(new Set(user.userRoles.map((ur) => ur.role.name)));
    const firstWh = user.userRoles.find((ur) => ur.warehouse?.id)?.warehouse?.id || null;
    const firstPos = user.userRoles.find((ur) => ur.pos?.id)?.pos?.id || null;

    let permissions: string[] = [];
    if (roles.includes(SystemRole.ROOT)) {
      const allPerms = await this.prisma.permission.findMany({
        select: { module: true, resource: true, action: true },
      });
      const rootSet = new Set<string>(['*']);
      for (const p of allPerms) {
        rootSet.add(`${p.module}.${p.action}`);
        rootSet.add(`${p.resource}.${p.action}`);
      }
      permissions = Array.from(rootSet);
    } else {
      const permissionSet = new Set<string>();
      for (const ur of user.userRoles) {
        for (const rp of ur.role.rolePermissions) {
          permissionSet.add(`${rp.permission.module}.${rp.permission.action}`);
          permissionSet.add(`${rp.permission.resource}.${rp.permission.action}`);
        }
      }
      for (const up of user.userPermissions) {
        const permKey1 = `${up.permission.module}.${up.permission.action}`;
        const permKey2 = `${up.permission.resource}.${up.permission.action}`;
        if (up.granted) {
          permissionSet.add(permKey1);
          permissionSet.add(permKey2);
        } else {
          permissionSet.delete(permKey1);
          permissionSet.delete(permKey2);
        }
      }
      permissions = Array.from(permissionSet);
    }

    userRbacCache.set(userId, {
      roles,
      permissions,
      warehouseId: firstWh,
      posId: firstPos,
      cacheUntilMs: now + RBAC_CACHE_TTL_MS,
    });
    if (userRbacCache.size > 2000) {
      const oldest = userRbacCache.keys().next().value;
      if (oldest) userRbacCache.delete(oldest);
    }

    return {
      roles,
      permissions,
      warehouseId: firstWh,
      posId: firstPos,
    };
  }

  async validate(payload: UserJwtPayload) {
    if (!payload || !payload.sub || !payload.sessionId) {
      throw new UnauthorizedException('Jeton invalide');
    }

    const now = Date.now();
    const cached = sessionValidationCache.get(payload.sessionId);

    if (cached && now < cached.cacheUntilMs && now < cached.expiresAtMs) {
      if (now - cached.lastDbWriteMs > LAST_ACTIVE_DEBOUNCE_MS) {
        cached.lastDbWriteMs = now;
        void this.prisma.session
          .update({
            where: { id: payload.sessionId },
            data: { lastActiveAt: new Date(now) },
          })
          .catch(() => null);
      }
      const liveRbac = await this.resolveLiveRbac(payload.sub);
      return {
        id: payload.sub,
        email: payload.email,
        roles: liveRbac?.roles ?? payload.roles ?? [],
        permissions: liveRbac?.permissions ?? payload.permissions ?? [],
        warehouseId: liveRbac?.warehouseId ?? payload.warehouseId ?? null,
        posId: liveRbac?.posId ?? payload.posId ?? null,
        sessionId: payload.sessionId,
      };
    }

    // Verify session in database when cache misses or expires
    const session = await this.prisma.session.findUnique({
      where: { id: payload.sessionId },
      select: {
        id: true,
        isActive: true,
        expiresAt: true,
        lastActiveAt: true,
        user: {
          select: {
            id: true,
            email: true,
            isActive: true,
            deletedAt: true,
            lockedUntil: true,
          },
        },
      },
    });

    if (!session || !session.isActive || session.expiresAt.getTime() < now) {
      sessionValidationCache.delete(payload.sessionId);
      throw new UnauthorizedException('Session expirée ou fermée');
    }

    if (!session.user || !session.user.isActive || session.user.deletedAt) {
      sessionValidationCache.delete(payload.sessionId);
      throw new UnauthorizedException('Compte utilisateur désactivé ou supprimé');
    }

    if (session.user.lockedUntil && session.user.lockedUntil.getTime() > now) {
      sessionValidationCache.delete(payload.sessionId);
      throw new UnauthorizedException('Compte temporairement verrouillé');
    }

    const lastWrite = session.lastActiveAt ? session.lastActiveAt.getTime() : 0;
    const shouldWriteLastActive = now - lastWrite > LAST_ACTIVE_DEBOUNCE_MS;
    if (shouldWriteLastActive) {
      void this.prisma.session
        .update({
          where: { id: session.id },
          data: { lastActiveAt: new Date(now) },
        })
        .catch(() => null);
    }

    sessionValidationCache.set(payload.sessionId, {
      expiresAtMs: session.expiresAt.getTime(),
      cacheUntilMs: now + SESSION_CACHE_TTL_MS,
      lastDbWriteMs: shouldWriteLastActive ? now : lastWrite,
      userId: session.user.id,
    });

    if (sessionValidationCache.size > 2000) {
      const oldestKey = sessionValidationCache.keys().next().value;
      if (oldestKey) sessionValidationCache.delete(oldestKey);
    }

    const liveRbac = await this.resolveLiveRbac(payload.sub);

    return {
      id: payload.sub,
      email: payload.email,
      roles: liveRbac?.roles ?? payload.roles ?? [],
      permissions: liveRbac?.permissions ?? payload.permissions ?? [],
      warehouseId: liveRbac?.warehouseId ?? payload.warehouseId ?? null,
      posId: liveRbac?.posId ?? payload.posId ?? null,
      sessionId: payload.sessionId,
    };
  }
}
