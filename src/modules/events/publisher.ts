import type { Redis } from 'ioredis';
import { getRedisClient } from '../../db/redis.js';
import { env } from '../../config/env.js';

export class SpacesEventPublisher {
  private redis?: Redis;
  private readonly streamKey: string;

  constructor(redis?: Redis, streamKey: string = env.EVENTS_STREAM) {
    this.redis = redis;
    this.streamKey = streamKey;
  }

  private getRedis(): Redis | null {
    try {
      return this.redis ?? getRedisClient();
    } catch {
      return null;
    }
  }

  async publish(type: string, payload: Record<string, unknown>): Promise<void> {
    const r = this.getRedis();
    if (!r) return;
    try {
      await r.xadd(this.streamKey, '*', 'type', type, 'payload', JSON.stringify(payload));
    } catch (err: unknown) {
      console.error(`[SpacesEventPublisher] Failed publishing ${type}:`, (err as Error).message);
    }
  }

  async invalidateSpacePermissionsCache(spaceId: string, channelId?: string): Promise<void> {
    const r = this.getRedis();
    if (!r) return;
    const pattern = channelId
      ? `space:perm:${spaceId}:${channelId}:*`
      : `space:perm:${spaceId}:*`;

    try {
      if (typeof (r as any).scan === 'function') {
        let cursor = '0';
        do {
          const [nextCursor, keys] = (await (r as any).scan(
            cursor,
            'MATCH',
            pattern,
            'COUNT',
            100
          )) as [string, string[]];
          cursor = nextCursor;
          if (keys.length > 0) {
            await r.del(...keys);
          }
        } while (cursor !== '0');
      } else if (typeof (r as any).keys === 'function') {
        const keys = await (r as any).keys(pattern);
        if (keys.length > 0) {
          await r.del(...keys);
        }
      }
    } catch {
      // Non-blocking cache invalidation
    }
  }

  async publishSpaceCreated(spaceId: string, ownerId: string, name: string): Promise<void> {
    await this.publish('spaces.space.created', {
      spaceId,
      ownerId,
      name,
      at: new Date().toISOString(),
    });
  }

  async publishSpaceUpdated(spaceId: string, by: string): Promise<void> {
    await this.publish('spaces.space.updated', {
      spaceId,
      by,
      at: new Date().toISOString(),
    });
  }

  async publishSpaceDeleted(spaceId: string, by: string): Promise<void> {
    await this.invalidateSpacePermissionsCache(spaceId);
    await this.publish('spaces.space.deleted', {
      spaceId,
      by,
      at: new Date().toISOString(),
    });
  }

  async publishMemberAdded(spaceId: string, userId: string, addedBy: string): Promise<void> {
    await this.invalidateSpacePermissionsCache(spaceId);
    await this.publish('spaces.member.added', {
      spaceId,
      userId,
      addedBy,
      at: new Date().toISOString(),
    });
  }

  async publishMemberRemoved(spaceId: string, userId: string, removedBy: string): Promise<void> {
    await this.invalidateSpacePermissionsCache(spaceId);
    await this.publish('spaces.member.removed', {
      spaceId,
      userId,
      removedBy,
      at: new Date().toISOString(),
    });
  }

  async publishRoleChanged(spaceId: string, roleId: string, by: string): Promise<void> {
    await this.invalidateSpacePermissionsCache(spaceId);
    await this.publish('spaces.role.changed', {
      spaceId,
      roleId,
      by,
      at: new Date().toISOString(),
    });
  }

  async publishMemberRolesChanged(spaceId: string, userId: string, by: string): Promise<void> {
    await this.invalidateSpacePermissionsCache(spaceId);
    await this.publish('spaces.member.roles.changed', {
      spaceId,
      userId,
      by,
      at: new Date().toISOString(),
    });
  }

  async publishMemberUpdated(
    spaceId: string,
    userId: string,
    patch: { nickname?: string | null; roles?: string[]; timeoutUntil?: string | null },
    by: string
  ): Promise<void> {
    await this.invalidateSpacePermissionsCache(spaceId);
    await this.publish('spaces.member.updated', {
      spaceId,
      userId,
      ...patch,
      by,
      at: new Date().toISOString(),
    });
  }

  async publishMemberBanned(
    spaceId: string,
    userId: string,
    bannedBy: string,
    reason?: string | null
  ): Promise<void> {
    await this.invalidateSpacePermissionsCache(spaceId);
    await this.publish('spaces.member.banned', {
      spaceId,
      userId,
      bannedBy,
      reason: reason ?? null,
      at: new Date().toISOString(),
    });
  }

  async publishMemberTimedOut(
    spaceId: string,
    userId: string,
    timeoutUntil: string | null,
    by: string
  ): Promise<void> {
    await this.invalidateSpacePermissionsCache(spaceId);
    await this.publish('spaces.member.timed_out', {
      spaceId,
      userId,
      timeoutUntil,
      by,
      at: new Date().toISOString(),
    });
  }

  async publishChannelCreated(
    spaceId: string,
    channelId: string,
    kind: 'text' | 'voice' | 'announcement' | 'forum',
    name: string
  ): Promise<void> {
    await this.publish('spaces.channel.created', {
      spaceId,
      channelId,
      kind,
      name,
      at: new Date().toISOString(),
    });
  }

  async publishChannelUpdated(spaceId: string, channelId: string, by: string): Promise<void> {
    await this.publish('spaces.channel.updated', {
      spaceId,
      channelId,
      by,
      at: new Date().toISOString(),
    });
  }

  async publishChannelDeleted(spaceId: string, channelId: string, by: string): Promise<void> {
    await this.invalidateSpacePermissionsCache(spaceId, channelId);
    await this.publish('spaces.channel.deleted', {
      spaceId,
      channelId,
      by,
      at: new Date().toISOString(),
    });
  }

  async publishChannelPermissionsChanged(spaceId: string, channelId: string, by: string): Promise<void> {
    await this.invalidateSpacePermissionsCache(spaceId, channelId);
    await this.publish('spaces.channel.permissions.changed', {
      spaceId,
      channelId,
      by,
      at: new Date().toISOString(),
    });
  }
}

export const defaultSpacesEventPublisher = new SpacesEventPublisher();
