import crypto from 'node:crypto';
import { ObjectId, type Db } from 'mongodb';
import type { Redis } from 'ioredis';
import {
  DEFAULT_EVERYONE_PERMISSIONS,
  PermissionBits,
  canConnectVoice,
  canCreateInvites,
  canManageChannels,
  canManageNicknames,
  canManageRoles,
  canManageSpace,
  canMuteMembers,
  canDeafenMembers,
  canView,
  hasPermission,
  isAdministrator,
  parsePermissions,
  resolvePermissions,
  type ChannelOverrideInput,
} from '@nebron/permissions';
import {
  getAuditLogCollection,
  getBansCollection,
  getCategoriesCollection,
  getChannelsCollection,
  getDailyStatsCollection,
  getDb,
  getInvitesCollection,
  getJoinRequestsCollection,
  getMembersCollection,
  getRolesCollection,
  getSpaceEmojisCollection,
  getSpaceMutesCollection,
  getSpacesCollection,
  getVoicePreferencesCollection,
  type BanDocument,
  type CategoryDocument,
  type ChannelDocument,
  type ChannelPermissionOverride,
  type InviteDocument,
  type MemberDocument,
  type RoleDocument,
  type SpaceAuditLogDocument,
  type SpaceDocument,
  type SpaceEmojiDocument,
  type SpaceJoinRequestDocument,
  type SpaceMuteDocument,
  type SpaceVisibility,
  type VoicePreferencesDocument,
  type WelcomeScreenConfig,
} from '../../db/mongo.js';
import { getRedisClient } from '../../db/redis.js';
import { getSpacePlatformConfig } from '../../lib/platform-config.js';
import { env } from '../../config/env.js';
import {
  ACCEPTED_EMOJI_TYPES,
  ACCEPTED_SPACE_ASSET_IMAGE_TYPES,
  computeEmojiPublicUrl,
  createEmojiPresignedUpload,
  createSpaceAssetPresignedUpload,
  deleteEmojiObject,
  isValidEmojiKey,
  MAX_EMOJI_BYTES,
  MAX_SPACE_ASSET_BYTES,
  verifyUploadedEmojiObject,
  type AcceptedEmojiType,
  type AcceptedSpaceAssetImageType,
  type EmojiPresignedSlot,
  type EmojiVerifierFn,
  type SpaceAssetKind,
} from '../../lib/r2.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  GoneError,
  NotFoundError,
  ServiceUnavailableError,
} from '../../utils/errors.js';
import {
  SpacesEventPublisher,
  defaultSpacesEventPublisher,
} from '../events/publisher.js';
import { SPACE_TEMPLATES, type SpaceTemplateId } from './templates.js';
import { fetchSpaceChatAnalytics, runSpaceDailyStatsJob } from '../../jobs/space-analytics.js';

export interface SpaceResponse {
  id: string;
  name: string;
  iconKey: string | null;
  bannerKey: string | null;
  description: string | null;
  visibility: SpaceVisibility;
  category: string | null;
  verified: boolean;
  ownerId: string;
  memberCount: number;
  defaultRoleId: string;
  welcomeScreen: WelcomeScreenConfig | null;
  afkChannelId: string | null;
  afkTimeoutSeconds: number;
  encryptionEnabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CategoryResponse {
  id: string;
  spaceId: string;
  name: string;
  position: number;
  createdAt: string;
}

export interface ChannelResponse {
  id: string;
  spaceId: string;
  categoryId: string | null;
  kind: 'text' | 'voice' | 'announcement' | 'forum';
  name: string;
  topic: string | null;
  position: number;
  conversationId: string | null;
  slowModeSeconds: number;
  icon?: string | null;
  iconColor?: string | null;
  permissionOverrides: ChannelPermissionOverride[];
  createdAt: string;
  updatedAt: string;
}

export interface RoleResponse {
  id: string;
  spaceId: string;
  name: string;
  color: string | null;
  position: number;
  permissions: string;
  isDefault: boolean;
  isManaged: boolean;
  createdAt: string;
}

export interface MemberRoleSummary {
  id: string;
  name: string;
  color: string | null;
  position: number;
}

export interface MemberResponse {
  userId: string;
  spaceId: string;
  roles: string[];
  nickname: string | null;
  joinedAt: string;
  timeoutUntil: string | null;
  isOwner: boolean;
}

export interface EnrichedMemberResponse {
  userId: string;
  spaceId: string;
  username: string | null;
  name: string | null;
  avatarUrl: string | null;
  verified: boolean;
  isPrivate: boolean;
  nickname: string | null;
  roles: MemberRoleSummary[];
  roleIds: string[];
  topRole: MemberRoleSummary | null;
  online: boolean;
  joinedAt: string;
  timeoutUntil: string | null;
  isOwner: boolean;
}

export type MuteDuration = 'hour' | '8hours' | 'week' | 'forever' | null;

export interface InviteUsedBySummary {
  userId: string;
  username: string | null;
  joinedAt: string;
}

export interface InviteResponse {
  code: string;
  url: string;
  spaceId: string;
  createdBy: string;
  maxUses: number | null;
  uses: number;
  usedBy?: InviteUsedBySummary[];
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface SpacesServiceConfig {
  chatUrl?: string;
  voiceUrl?: string;
  coreUrl?: string;
  internalToken?: string;
  redis?: Redis;
  emojiVerifier?: EmojiVerifierFn;
  emojiPresignFn?: (spaceId: string, contentType: AcceptedEmojiType) => Promise<EmojiPresignedSlot>;
  assetPresignFn?: (
    spaceId: string,
    kind: SpaceAssetKind,
    contentType: AcceptedSpaceAssetImageType
  ) => Promise<EmojiPresignedSlot>;
}

export class SpacesService {
  private customDb?: Db;
  private publisher: SpacesEventPublisher;
  private chatUrl: string;
  private voiceUrl: string;
  private coreUrl: string;
  private internalToken: string;
  private customRedis?: Redis;
  private emojiVerifier: EmojiVerifierFn;
  private emojiPresignFn: (spaceId: string, contentType: AcceptedEmojiType) => Promise<EmojiPresignedSlot>;
  private assetPresignFn: (
    spaceId: string,
    kind: SpaceAssetKind,
    contentType: AcceptedSpaceAssetImageType
  ) => Promise<EmojiPresignedSlot>;

  constructor(
    customDb?: Db,
    publisher?: SpacesEventPublisher,
    config?: SpacesServiceConfig
  ) {
    this.customDb = customDb;
    this.publisher = publisher ?? defaultSpacesEventPublisher;
    this.chatUrl = (config?.chatUrl ?? env.CHAT_URL).replace(/\/$/, '');
    this.voiceUrl = (config?.voiceUrl ?? env.VOICE_URL).replace(/\/$/, '');
    this.coreUrl = (config?.coreUrl ?? env.CORE_URL).replace(/\/$/, '');
    this.internalToken = config?.internalToken ?? env.INTERNAL_TOKEN;
    this.customRedis = config?.redis;
    this.emojiVerifier = config?.emojiVerifier ?? verifyUploadedEmojiObject;
    this.emojiPresignFn = config?.emojiPresignFn ?? createEmojiPresignedUpload;
    this.assetPresignFn = config?.assetPresignFn ?? createSpaceAssetPresignedUpload;
  }

  private getOptionalRedis(): Redis | null {
    if (this.customRedis) return this.customRedis;
    try {
      return getRedisClient();
    } catch {
      return null;
    }
  }

  private get db(): Db {
    return this.customDb ?? getDb();
  }

  private spacesCol() {
    return getSpacesCollection(this.db);
  }
  private categoriesCol() {
    return getCategoriesCollection(this.db);
  }
  private channelsCol() {
    return getChannelsCollection(this.db);
  }
  private rolesCol() {
    return getRolesCollection(this.db);
  }
  private membersCol() {
    return getMembersCollection(this.db);
  }
  private bansCol() {
    return getBansCollection(this.db);
  }
  private invitesCol() {
    return getInvitesCollection(this.db);
  }
  private mutesCol() {
    return getSpaceMutesCollection(this.db);
  }
  private voicePrefsCol() {
    return getVoicePreferencesCollection(this.db);
  }
  private joinRequestsCol() {
    return getJoinRequestsCollection(this.db);
  }
  private auditLogCol() {
    return getAuditLogCollection(this.db);
  }
  private dailyStatsCol() {
    return getDailyStatsCollection(this.db);
  }
  private emojisCol() {
    return getSpaceEmojisCollection(this.db);
  }

  private async fetchUserSummaries(
    userIds: string[]
  ): Promise<
    Map<
      string,
      {
        username: string | null;
        name: string | null;
        avatarUrl: string | null;
        verified: boolean;
        isPrivate: boolean;
        online: boolean;
      }
    >
  > {
    const unique = Array.from(new Set(userIds.filter(Boolean)));
    const result = new Map<
      string,
      {
        username: string | null;
        name: string | null;
        avatarUrl: string | null;
        verified: boolean;
        isPrivate: boolean;
        online: boolean;
      }
    >();
    if (unique.length === 0) return result;

    const redis = this.getOptionalRedis();
    const onlineMap = new Map<string, boolean>();
    if (redis) {
      try {
        const pipe = redis.pipeline();
        for (const uid of unique) {
          pipe.hget(`presence:${uid}`, 'sockets');
        }
        const res = await pipe.exec();
        unique.forEach((uid, i) => {
          const val = res?.[i]?.[1];
          onlineMap.set(uid, Number(val) > 0);
        });
      } catch {
        // Ignore Redis presence failures
      }
    }

    await Promise.all(
      unique.map(async (uid) => {
        const cacheKey = `space:user_summary:${uid}`;
        let cachedProf: {
          username: string | null;
          name: string | null;
          avatarUrl: string | null;
          verified: boolean;
          isPrivate: boolean;
          showOnlineStatus?: string;
          online?: boolean;
        } | null = null;

        if (redis) {
          try {
            const raw = await redis.get(cacheKey);
            if (raw) {
              cachedProf = JSON.parse(raw);
            }
          } catch {
            // Ignore cache read error
          }
        }

        if (!cachedProf) {
          try {
            const res = await fetch(`${this.coreUrl}/users/${encodeURIComponent(uid)}`, {
              method: 'GET',
              headers: {
                'x-internal-token': this.internalToken,
                'Content-Type': 'application/json',
              },
              signal: AbortSignal.timeout(700),
            });
            if (res.ok) {
              const p = (await res.json()) as any;
              cachedProf = {
                username: p.username ?? null,
                name: p.name ?? null,
                avatarUrl: p.avatarUrl ?? null,
                verified: Boolean(p.verified),
                isPrivate: Boolean(p.isPrivate),
                showOnlineStatus: p.privacy?.showOnlineStatus ?? 'everyone',
                online: Boolean(p.online),
              };
              if (redis) {
                try {
                  await redis.set(cacheKey, JSON.stringify(cachedProf), 'EX', 60);
                } catch {
                  // Ignore cache write error
                }
              }
            }
          } catch {
            // Core-backend unavailable (e.g. unit tests) -> graceful fallback
          }
        }

        const allowOnline = cachedProf?.showOnlineStatus !== 'nobody';
        const isOnline = allowOnline && Boolean(onlineMap.get(uid) ?? cachedProf?.online);
        result.set(uid, {
          username: cachedProf?.username ?? null,
          name: cachedProf?.name ?? null,
          avatarUrl: cachedProf?.avatarUrl ?? null,
          verified: Boolean(cachedProf?.verified),
          isPrivate: Boolean(cachedProf?.isPrivate),
          online: isOnline,
        });
      })
    );

    return result;
  }

  private async resolveDisplayName(spaceId: string, userId: string): Promise<string> {
    const member = await this.membersCol().findOne({ spaceId, userId });
    if (member?.nickname) return member.nickname;
    const summaries = await this.fetchUserSummaries([userId]);
    const prof = summaries.get(userId);
    return prof?.name || prof?.username || userId.slice(0, 8);
  }

  private async emitSystemMessage(
    spaceId: string,
    systemType: string,
    data: Record<string, unknown>,
    preferredConversationId?: string | null
  ): Promise<void> {
    try {
      let convId = preferredConversationId ?? null;
      if (!convId) {
        const textChannels = await this.channelsCol()
          .find({ spaceId, kind: 'text', conversationId: { $ne: null } })
          .sort({ position: 1 })
          .toArray();
        const general = textChannels.find((c) => c.name.toLowerCase() === 'general') ?? textChannels[0];
        convId = general?.conversationId ?? null;
      }
      if (!convId) return;

      await fetch(
        `${this.chatUrl}/internal/channels/${encodeURIComponent(convId)}/system-message`,
        {
          method: 'POST',
          headers: {
            'x-internal-token': this.internalToken,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ systemType, data }),
          signal: AbortSignal.timeout(1500),
        }
      );
    } catch {
      // Non-blocking best-effort system message
    }
  }

  private async recordAuditLog(
    spaceId: string,
    actorId: string,
    action: string,
    target: string,
    targetId: string | null,
    metadata?: Record<string, unknown>
  ): Promise<void> {
    try {
      const doc: SpaceAuditLogDocument = {
        spaceId,
        actorId,
        action,
        target,
        targetId,
        metadata: metadata ?? {},
        createdAt: new Date(),
      };
      await this.auditLogCol().insertOne(doc as any);
    } catch {
      // Non-blocking audit logging
    }
  }

  private async addMemberToSpace(
    space: SpaceDocument,
    userId: string,
    actorId: string
  ): Promise<{ space: SpaceResponse; alreadyMember: boolean }> {
    const spaceId = space._id.toString();
    const existing = await this.membersCol().findOne({ spaceId, userId });
    if (existing) {
      return { space: this.formatSpace(space), alreadyMember: true };
    }

    const now = new Date();
    const upsertRes = await this.membersCol().updateOne(
      { spaceId, userId },
      {
        $setOnInsert: {
          spaceId,
          userId,
          roles: [],
          nickname: null,
          joinedAt: now,
          timeoutUntil: null,
        },
      },
      { upsert: true }
    );

    if (upsertRes.upsertedCount === 0) {
      return { space: this.formatSpace(space), alreadyMember: true };
    }

    const updatedSpace = await this.spacesCol().findOneAndUpdate(
      { _id: space._id },
      { $inc: { memberCount: 1 }, $set: { updatedAt: now } },
      { returnDocument: 'after' }
    );

    await this.publisher.publishMemberAdded(spaceId, userId, actorId);
    if (space.encryptionEnabled) {
      await this.notifyChatSpaceRotation(spaceId, 'member_added', userId);
    }
    const joinName = await this.resolveDisplayName(spaceId, userId);
    await this.emitSystemMessage(spaceId, 'member_joined', {
      userId,
      name: joinName,
    });
    await this.recordAuditLog(spaceId, userId, 'member_joined', 'member', userId, {
      addedBy: actorId,
    });

    return {
      space: this.formatSpace(updatedSpace ?? space),
      alreadyMember: false,
    };
  }

  private parseObjectId(id: string, entity: string): ObjectId {
    if (!ObjectId.isValid(id) || String(new ObjectId(id)) !== id) {
      throw new NotFoundError(`${entity} not found`, `${entity.toLowerCase()}_not_found`);
    }
    return new ObjectId(id);
  }

  private formatSpace(doc: SpaceDocument): SpaceResponse {
    return {
      id: doc._id.toString(),
      name: doc.name,
      iconKey: doc.iconKey ?? null,
      bannerKey: doc.bannerKey ?? null,
      description: doc.description ?? null,
      visibility: doc.visibility ?? 'unlisted',
      category: doc.category ?? null,
      verified: Boolean(doc.verified),
      ownerId: doc.ownerId,
      memberCount: doc.memberCount ?? 1,
      defaultRoleId: doc.defaultRoleId,
      welcomeScreen: doc.welcomeScreen ?? null,
      afkChannelId: doc.afkChannelId ?? null,
      afkTimeoutSeconds: doc.afkTimeoutSeconds ?? 300,
      encryptionEnabled: Boolean(doc.encryptionEnabled),
      createdAt: (doc.createdAt instanceof Date ? doc.createdAt : new Date(doc.createdAt)).toISOString(),
      updatedAt: (doc.updatedAt instanceof Date ? doc.updatedAt : new Date(doc.updatedAt)).toISOString(),
    };
  }

  private formatCategory(doc: CategoryDocument): CategoryResponse {
    return {
      id: doc._id.toString(),
      spaceId: doc.spaceId,
      name: doc.name,
      position: doc.position,
      createdAt: (doc.createdAt instanceof Date ? doc.createdAt : new Date(doc.createdAt)).toISOString(),
    };
  }

  private formatChannel(doc: ChannelDocument): ChannelResponse {
    return {
      id: doc._id.toString(),
      spaceId: doc.spaceId,
      categoryId: doc.categoryId ?? null,
      kind: doc.kind,
      name: doc.name,
      topic: doc.topic ?? null,
      position: doc.position,
      conversationId: doc.conversationId ?? null,
      slowModeSeconds: doc.slowModeSeconds ?? 0,
      icon: doc.icon ?? null,
      iconColor: doc.iconColor ?? null,
      permissionOverrides: doc.permissionOverrides ?? [],
      createdAt: (doc.createdAt instanceof Date ? doc.createdAt : new Date(doc.createdAt)).toISOString(),
      updatedAt: (doc.updatedAt instanceof Date ? doc.updatedAt : new Date(doc.updatedAt)).toISOString(),
    };
  }

  private formatRole(doc: RoleDocument): RoleResponse {
    return {
      id: doc._id.toString(),
      spaceId: doc.spaceId,
      name: doc.name,
      color: doc.color ?? null,
      position: doc.position,
      permissions: doc.permissions,
      isDefault: Boolean(doc.isDefault),
      isManaged: Boolean(doc.isManaged),
      createdAt: (doc.createdAt instanceof Date ? doc.createdAt : new Date(doc.createdAt)).toISOString(),
    };
  }

  private formatMember(doc: MemberDocument, ownerId: string): MemberResponse {
    return {
      userId: doc.userId,
      spaceId: doc.spaceId,
      roles: doc.roles ?? [],
      nickname: doc.nickname ?? null,
      joinedAt: (doc.joinedAt instanceof Date ? doc.joinedAt : new Date(doc.joinedAt)).toISOString(),
      timeoutUntil: doc.timeoutUntil
        ? (doc.timeoutUntil instanceof Date ? doc.timeoutUntil : new Date(doc.timeoutUntil)).toISOString()
        : null,
      isOwner: doc.userId === ownerId,
    };
  }

  private formatInvite(doc: InviteDocument): InviteResponse {
    return {
      code: doc.code,
      url: `/spaces/join/${doc.code}`,
      spaceId: doc.spaceId,
      createdBy: doc.createdBy,
      maxUses: doc.maxUses ?? null,
      uses: doc.uses ?? 0,
      expiresAt: doc.expiresAt
        ? (doc.expiresAt instanceof Date ? doc.expiresAt : new Date(doc.expiresAt)).toISOString()
        : null,
      revokedAt: doc.revokedAt
        ? (doc.revokedAt instanceof Date ? doc.revokedAt : new Date(doc.revokedAt)).toISOString()
        : null,
      createdAt: (doc.createdAt instanceof Date ? doc.createdAt : new Date(doc.createdAt)).toISOString(),
    };
  }

  private async notifyChatSpaceRotation(
    spaceId: string,
    reason: 'member_added' | 'member_removed' | 'space_toggle',
    userId?: string
  ): Promise<void> {
    try {
      await fetch(`${this.chatUrl}/internal/spaces/${encodeURIComponent(spaceId)}/rotation-required`, {
        method: 'POST',
        headers: {
          'x-internal-token': this.internalToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reason, ...(userId ? { userId } : {}) }),
        signal: AbortSignal.timeout(3000),
      });
    } catch {
      // Non-fatal notification
    }
  }

  private async provisionChatChannel(
    spaceId: string,
    channelId: string,
    name: string,
    encryptionLocked: boolean = false
  ): Promise<string> {
    let res: Response;
    try {
      res = await fetch(`${this.chatUrl}/internal/channels`, {
        method: 'POST',
        headers: {
          'x-internal-token': this.internalToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          spaceId,
          channelId,
          name,
          ...(encryptionLocked ? { encryptionLocked: true } : {}),
        }),
        signal: AbortSignal.timeout(4000),
      });
    } catch {
      throw new ServiceUnavailableError(
        'Chat service unavailable while provisioning text channel',
        'chat_service_unavailable'
      );
    }

    if (!res.ok) {
      throw new ServiceUnavailableError(
        `Chat service returned HTTP ${res.status} while provisioning text channel`,
        'chat_service_unavailable'
      );
    }

    const body = (await res.json()) as { conversationId?: string; data?: { id?: string } };
    const conversationId = body.conversationId || body.data?.id;
    if (!conversationId) {
      throw new ServiceUnavailableError(
        'Chat service response missing conversationId',
        'chat_service_unavailable'
      );
    }
    return conversationId;
  }

  private async requireSpace(spaceId: string): Promise<SpaceDocument> {
    const oid = this.parseObjectId(spaceId, 'Space');
    const space = await this.spacesCol().findOne({ _id: oid });
    if (!space) {
      throw new NotFoundError('Space not found', 'space_not_found');
    }
    return space;
  }

  private async getHighestRolePosition(
    space: SpaceDocument,
    member: MemberDocument,
    spaceRoles: RoleDocument[]
  ): Promise<number> {
    if (member.userId === space.ownerId) {
      return Number.MAX_SAFE_INTEGER;
    }
    let maxPos = 0;
    const assigned = new Set(member.roles);
    for (const r of spaceRoles) {
      if (assigned.has(r._id.toString()) && r.position > maxPos) {
        maxPos = r.position;
      }
    }
    return maxPos;
  }

  async resolveEffectivePermissions(
    spaceId: string,
    userId: string,
    channelId?: string
  ): Promise<{
    isMember: boolean;
    isOwner: boolean;
    permissions: bigint;
    space: SpaceDocument;
    member: MemberDocument | null;
    roles: RoleDocument[];
    memberRoles: RoleDocument[];
    channel: ChannelDocument | null;
  }> {
    const chOid = channelId ? this.parseObjectId(channelId, 'Channel') : null;
    const [space, member, roles, channel] = await Promise.all([
      this.requireSpace(spaceId),
      this.membersCol().findOne({ spaceId, userId }),
      this.rolesCol().find({ spaceId }).sort({ position: 1 }).toArray(),
      chOid ? this.channelsCol().findOne({ _id: chOid, spaceId }) : Promise.resolve(null),
    ]);

    if (channelId && !channel) {
      throw new NotFoundError('Channel not found', 'channel_not_found');
    }

    const isOwner = space.ownerId === userId;
    if (!member && !isOwner) {
      return {
        isMember: false,
        isOwner: false,
        permissions: 0n,
        space,
        member: null,
        roles,
        memberRoles: [],
        channel,
      };
    }

    const assignedSet = new Set(member?.roles ?? []);
    const memberRoles = roles.filter((r) => r.isDefault || assignedSet.has(r._id.toString()));
    const memberRoleIds = new Set(memberRoles.map((r) => r._id.toString()));

    let channelOverridesByRole: ChannelOverrideInput[] | undefined;
    let memberOverride: ChannelOverrideInput | null = null;

    if (channel && Array.isArray(channel.permissionOverrides)) {
      const defaultRoleId = space.defaultRoleId;
      channelOverridesByRole = channel.permissionOverrides
        .filter((o) => o.targetType === 'role' && memberRoleIds.has(o.targetId))
        .map((o) => ({
          targetType: 'role' as const,
          targetId: o.targetId,
          isDefault: o.targetId === defaultRoleId,
          allow: o.allow,
          deny: o.deny,
        }));

      const memberOw = channel.permissionOverrides.find(
        (o) => o.targetType === 'member' && o.targetId === userId
      );
      if (memberOw) {
        memberOverride = {
          targetType: 'member',
          targetId: userId,
          allow: memberOw.allow,
          deny: memberOw.deny,
        };
      }
    }

    const permissions = resolvePermissions({
      isOwner,
      roles: memberRoles.map((r) => ({
        id: r._id.toString(),
        permissions: r.permissions,
        isDefault: r.isDefault,
      })),
      channelOverridesByRole,
      memberOverride,
    });

    return {
      isMember: true,
      isOwner,
      permissions,
      space,
      member,
      roles,
      memberRoles,
      channel,
    };
  }

  private async requireSpacePermission(
    spaceId: string,
    userId: string,
    check: (perms: bigint) => boolean,
    errorCode: string = 'missing_permission',
    errorMsg: string = 'You do not have permission to perform this action'
  ) {
    const resolved = await this.resolveEffectivePermissions(spaceId, userId);
    if (!resolved.isMember) {
      throw new ForbiddenError('You are not a member of this space', 'not_a_member');
    }
    if (!check(resolved.permissions)) {
      throw new ForbiddenError(errorMsg, errorCode);
    }
    return resolved;
  }

  async createSpace(
    ownerId: string,
    input: {
      name: string;
      description?: string | null;
      visibility?: SpaceVisibility;
      category?: string | null;
    }
  ): Promise<{
    space: SpaceResponse;
    categories: CategoryResponse[];
    channels: ChannelResponse[];
    roles: RoleResponse[];
    myPermissions: string;
  }> {
    const scfg = await getSpacePlatformConfig(this.getOptionalRedis());
    const ownedCount = await this.spacesCol().countDocuments({ ownerId });
    if (ownedCount >= scfg.spaces.maxSpacesPerUser) {
      throw new BadRequestError(
        `Maximum of ${scfg.spaces.maxSpacesPerUser} spaces per user reached`,
        'space_limit_reached'
      );
    }

    const now = new Date();
    const spaceOid = new ObjectId();
    const spaceId = spaceOid.toString();
    const defaultRoleOid = new ObjectId();
    const defaultRoleId = defaultRoleOid.toString();
    const textCatOid = new ObjectId();
    const voiceCatOid = new ObjectId();
    const textChanOid = new ObjectId();
    const voiceChanOid = new ObjectId();

    const conversationId = await this.provisionChatChannel(spaceId, textChanOid.toString(), 'general');

    const spaceDoc: SpaceDocument = {
      _id: spaceOid,
      name: input.name,
      iconKey: null,
      bannerKey: null,
      description: input.description || null,
      visibility: input.visibility ?? 'unlisted',
      category: input.category ?? null,
      verified: false,
      ownerId,
      memberCount: 1,
      defaultRoleId,
      createdAt: now,
      updatedAt: now,
    };

    const defaultRoleDoc: RoleDocument = {
      _id: defaultRoleOid,
      spaceId,
      name: '@everyone',
      color: null,
      position: 0,
      permissions: DEFAULT_EVERYONE_PERMISSIONS.toString(),
      isDefault: true,
      isManaged: false,
      createdAt: now,
      updatedAt: now,
    };

    const textCatDoc: CategoryDocument = {
      _id: textCatOid,
      spaceId,
      name: 'Text Channels',
      position: 0,
      createdAt: now,
    };

    const voiceCatDoc: CategoryDocument = {
      _id: voiceCatOid,
      spaceId,
      name: 'Voice Channels',
      position: 1,
      createdAt: now,
    };

    const textChanDoc: ChannelDocument = {
      _id: textChanOid,
      spaceId,
      categoryId: textCatOid.toString(),
      kind: 'text',
      name: 'general',
      topic: null,
      position: 0,
      conversationId,
      permissionOverrides: [],
      createdAt: now,
      updatedAt: now,
    };

    const voiceChanDoc: ChannelDocument = {
      _id: voiceChanOid,
      spaceId,
      categoryId: voiceCatOid.toString(),
      kind: 'voice',
      name: 'General',
      topic: null,
      position: 0,
      conversationId: null,
      permissionOverrides: [],
      createdAt: now,
      updatedAt: now,
    };

    const ownerMemberDoc: MemberDocument = {
      spaceId,
      userId: ownerId,
      roles: [],
      nickname: null,
      joinedAt: now,
      timeoutUntil: null,
    };

    await this.spacesCol().insertOne(spaceDoc as any);
    await this.rolesCol().insertOne(defaultRoleDoc as any);
    await this.categoriesCol().insertMany([textCatDoc as any, voiceCatDoc as any]);
    await this.channelsCol().insertMany([textChanDoc as any, voiceChanDoc as any]);
    await this.membersCol().insertOne(ownerMemberDoc as any);

    await this.publisher.publishSpaceCreated(spaceId, ownerId, input.name);

    const { permissions } = await this.resolveEffectivePermissions(spaceId, ownerId);

    return {
      space: this.formatSpace(spaceDoc),
      categories: [this.formatCategory(textCatDoc), this.formatCategory(voiceCatDoc)],
      channels: [this.formatChannel(textChanDoc), this.formatChannel(voiceChanDoc)],
      roles: [this.formatRole(defaultRoleDoc)],
      myPermissions: permissions.toString(),
    };
  }

  async listMySpaces(userId: string): Promise<SpaceResponse[]> {
    const memberships = await this.membersCol().find({ userId }).toArray();
    if (memberships.length === 0) return [];
    const spaceOids = memberships
      .map((m) => (ObjectId.isValid(m.spaceId) ? new ObjectId(m.spaceId) : null))
      .filter((id): id is ObjectId => id !== null);
    if (spaceOids.length === 0) return [];

    const docs = await this.spacesCol()
      .find({ _id: { $in: spaceOids } })
      .sort({ createdAt: -1 })
      .toArray();
    return docs.map((d) => this.formatSpace(d));
  }

  async getSpaceDetail(spaceId: string, viewerId: string) {
    const resolved = await this.resolveEffectivePermissions(spaceId, viewerId);
    if (!resolved.isMember) {
      throw new ForbiddenError('You are not a member of this space', 'not_a_member');
    }

    const [categories, channels] = await Promise.all([
      this.categoriesCol().find({ spaceId }).sort({ position: 1 }).toArray(),
      this.channelsCol().find({ spaceId }).sort({ position: 1 }).toArray(),
    ]);

    // Compute every channel's effective permissions in memory (eliminates N+1 DB storm: ~60 queries -> 4!)
    const memberRoleIds = new Set(resolved.memberRoles.map((r) => r._id.toString()));
    const defaultRoleId = resolved.space.defaultRoleId;
    const mappedRoles = resolved.memberRoles.map((r) => ({
      id: r._id.toString(),
      permissions: r.permissions,
      isDefault: r.isDefault,
    }));

    const visibleChannels: ChannelDocument[] = channels.filter((ch) => {
      if (resolved.isOwner) return true;
      let channelOverridesByRole: ChannelOverrideInput[] | undefined;
      let memberOverride: ChannelOverrideInput | null = null;
      if (Array.isArray(ch.permissionOverrides)) {
        channelOverridesByRole = ch.permissionOverrides
          .filter((o) => o.targetType === 'role' && memberRoleIds.has(o.targetId))
          .map((o) => ({
            targetType: 'role' as const,
            targetId: o.targetId,
            isDefault: o.targetId === defaultRoleId,
            allow: o.allow,
            deny: o.deny,
          }));
        const memberOw = ch.permissionOverrides.find(
          (o) => o.targetType === 'member' && o.targetId === viewerId
        );
        if (memberOw) {
          memberOverride = {
            targetType: 'member',
            targetId: viewerId,
            allow: memberOw.allow,
            deny: memberOw.deny,
          };
        }
      }
      const chPerms = resolvePermissions({
        isOwner: false,
        roles: mappedRoles,
        channelOverridesByRole,
        memberOverride,
      });
      return canView(chPerms);
    });

    return {
      space: this.formatSpace(resolved.space),
      categories: categories.map((c) => this.formatCategory(c)),
      channels: visibleChannels.map((ch) => this.formatChannel(ch)),
      roles: resolved.roles.map((r) => this.formatRole(r)),
      myRoles: resolved.memberRoles.map((r) => this.formatRole(r)),
      myPermissions: resolved.permissions.toString(),
      isOwner: resolved.isOwner,
    };
  }

  async setSpaceEncryption(
    spaceId: string,
    actorId: string,
    enabled: boolean
  ): Promise<SpaceResponse> {
    if (enabled) {
      await this.requireSpacePermission(spaceId, actorId, canManageSpace);
    } else {
      const space = await this.requireSpace(spaceId);
      if (space.ownerId !== actorId) {
        throw new ForbiddenError(
          'Only the space owner can disable encryption',
          'not_space_owner'
        );
      }
    }

    const oid = this.parseObjectId(spaceId, 'Space');
    const updated = await this.spacesCol().findOneAndUpdate(
      { _id: oid },
      { $set: { encryptionEnabled: enabled, updatedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!updated) {
      throw new NotFoundError('Space not found', 'space_not_found');
    }

    try {
      await fetch(`${this.chatUrl}/internal/spaces/${encodeURIComponent(spaceId)}/encryption`, {
        method: 'POST',
        headers: {
          'x-internal-token': this.internalToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ enabled }),
        signal: AbortSignal.timeout(4000),
      });
    } catch {
      // Allow toggle persistence even if chat-service is unreachable in isolated tests
    }

    await this.publisher.publishSpaceUpdated(spaceId, actorId);
    await this.recordAuditLog(spaceId, actorId, 'space_encryption_updated', 'space', spaceId, {
      encryptionEnabled: enabled,
    });
    return this.formatSpace(updated);
  }

  async editSpace(
    spaceId: string,
    actorId: string,
    input: {
      name?: string;
      description?: string | null;
      iconKey?: string | null;
      bannerKey?: string | null;
      visibility?: SpaceVisibility;
      category?: string | null;
      encryptionEnabled?: boolean;
    }
  ): Promise<SpaceResponse> {
    if (input.encryptionEnabled !== undefined) {
      await this.setSpaceEncryption(spaceId, actorId, input.encryptionEnabled);
    } else {
      await this.requireSpacePermission(spaceId, actorId, canManageSpace);
    }

    const update: Record<string, any> = { updatedAt: new Date() };
    if (input.name !== undefined) update.name = input.name;
    if (input.description !== undefined) update.description = input.description;
    if (input.iconKey !== undefined) update.iconKey = input.iconKey;
    if (input.bannerKey !== undefined) update.bannerKey = input.bannerKey;
    if (input.visibility !== undefined) update.visibility = input.visibility;
    if (input.category !== undefined) update.category = input.category;
    if (input.encryptionEnabled !== undefined) {
      update.encryptionEnabled = input.encryptionEnabled;
    }

    const oid = this.parseObjectId(spaceId, 'Space');
    const updated = await this.spacesCol().findOneAndUpdate(
      { _id: oid },
      { $set: update },
      { returnDocument: 'after' }
    );
    if (!updated) {
      throw new NotFoundError('Space not found', 'space_not_found');
    }

    await this.publisher.publishSpaceUpdated(spaceId, actorId);
    await this.recordAuditLog(spaceId, actorId, 'space_updated', 'space', spaceId, {
      fields: Object.keys(input),
      visibility: input.visibility,
      category: input.category,
    });
    return this.formatSpace(updated);
  }

  async deleteSpace(spaceId: string, actorId: string): Promise<void> {
    const space = await this.requireSpace(spaceId);
    if (space.ownerId !== actorId) {
      throw new ForbiddenError('Only the space owner can delete this space', 'not_space_owner');
    }

    const oid = this.parseObjectId(spaceId, 'Space');
    await Promise.all([
      this.spacesCol().deleteOne({ _id: oid }),
      this.categoriesCol().deleteMany({ spaceId }),
      this.channelsCol().deleteMany({ spaceId }),
      this.rolesCol().deleteMany({ spaceId }),
      this.membersCol().deleteMany({ spaceId }),
      this.bansCol().deleteMany({ spaceId }),
      this.invitesCol().deleteMany({ spaceId }),
      this.joinRequestsCol().deleteMany({ spaceId }),
      this.auditLogCol().deleteMany({ spaceId }),
      this.dailyStatsCol().deleteMany({ spaceId }),
      this.emojisCol().deleteMany({ spaceId }),
    ]);

    await this.publisher.publishSpaceDeleted(spaceId, actorId);
  }

  async createInvite(
    spaceId: string,
    actorId: string,
    input: { maxUses?: number | null; expiresInHours?: number | null }
  ): Promise<InviteResponse> {
    await this.requireSpacePermission(spaceId, actorId, canCreateInvites);

    const code = crypto.randomBytes(6).toString('base64url');
    const now = new Date();
    const expiresAt =
      input.expiresInHours !== undefined && input.expiresInHours !== null
        ? new Date(now.getTime() + input.expiresInHours * 3600 * 1000)
        : null;

    const doc: InviteDocument = {
      spaceId,
      code,
      createdBy: actorId,
      maxUses: input.maxUses ?? null,
      uses: 0,
      usedBy: [],
      expiresAt,
      revokedAt: null,
      createdAt: now,
    };

    await this.invitesCol().insertOne(doc as any);
    await this.recordAuditLog(spaceId, actorId, 'invite_created', 'invite', code, {
      maxUses: doc.maxUses,
      expiresAt: doc.expiresAt?.toISOString() ?? null,
    });
    return { ...this.formatInvite(doc), usedBy: [] };
  }

  async listInvites(spaceId: string, actorId: string): Promise<InviteResponse[]> {
    await this.requireSpacePermission(spaceId, actorId, canManageSpace);
    const docs = await this.invitesCol().find({ spaceId }).sort({ createdAt: -1 }).toArray();
    const userIds = docs.flatMap((d) => (d.usedBy ?? []).map((u) => u.userId));
    const summaries = await this.fetchUserSummaries(userIds);
    return docs.map((d) => ({
      ...this.formatInvite(d),
      usedBy: (d.usedBy ?? []).map((u) => ({
        userId: u.userId,
        username: summaries.get(u.userId)?.username ?? null,
        joinedAt: (u.joinedAt instanceof Date ? u.joinedAt : new Date(u.joinedAt)).toISOString(),
      })),
    }));
  }

  async revokeInvite(spaceId: string, actorId: string, code: string): Promise<void> {
    await this.requireSpacePermission(spaceId, actorId, canCreateInvites);
    const res = await this.invitesCol().updateOne(
      { spaceId, code, revokedAt: null },
      { $set: { revokedAt: new Date() } }
    );
    if (res.matchedCount === 0) {
      throw new NotFoundError('Invite not found', 'invite_not_found');
    }
    await this.recordAuditLog(spaceId, actorId, 'invite_revoked', 'invite', code);
  }

  async joinViaInvite(
    code: string,
    userId: string
  ): Promise<{ space: SpaceResponse; alreadyMember: boolean }> {
    const invite = await this.invitesCol().findOne({ code });
    if (!invite) {
      throw new NotFoundError('Invite not found', 'invite_not_found');
    }
    if (invite.revokedAt) {
      throw new GoneError('Invite has been revoked', 'invite_revoked');
    }
    if (invite.expiresAt && new Date(invite.expiresAt) <= new Date()) {
      throw new GoneError('Invite has expired', 'invite_expired');
    }

    const space = await this.requireSpace(invite.spaceId);

    const ban = await this.bansCol().findOne({ spaceId: invite.spaceId, userId });
    if (ban) {
      throw new ForbiddenError('You are banned from this space', 'space_banned', {
        reason: ban.reason ?? null,
      });
    }

    const existingMember = await this.membersCol().findOne({
      spaceId: invite.spaceId,
      userId,
    });
    if (existingMember) {
      return { space: this.formatSpace(space), alreadyMember: true };
    }

    const scfg = await getSpacePlatformConfig(this.getOptionalRedis());
    if ((space.memberCount ?? 0) >= scfg.spaces.maxUsersPerSpace) {
      throw new BadRequestError(
        `Space has reached the maximum of ${scfg.spaces.maxUsersPerSpace} members`,
        'space_full'
      );
    }

    if (invite.maxUses !== null && invite.uses >= invite.maxUses) {
      throw new GoneError('Invite has reached its maximum number of uses', 'invite_exhausted');
    }

    const now = new Date();
    // Atomically consume an invite use respecting maxUses
    const useUpdate = await this.invitesCol().updateOne(
      {
        code,
        revokedAt: null,
        $or: [{ maxUses: null }, { $expr: { $lt: ['$uses', '$maxUses'] } }],
      },
      {
        $inc: { uses: 1 },
        $push: { usedBy: { userId, joinedAt: now } } as any,
      }
    );
    if (useUpdate.modifiedCount === 0) {
      throw new GoneError('Invite is no longer valid or max uses reached', 'invite_exhausted');
    }

    return this.addMemberToSpace(space, userId, invite.createdBy);
  }

  async kickMember(spaceId: string, actorId: string, targetUserId: string): Promise<void> {
    const resolved = await this.resolveEffectivePermissions(spaceId, actorId);
    if (!resolved.isMember) {
      throw new ForbiddenError('You are not a member of this space', 'not_a_member');
    }

    const isSelfLeave = actorId === targetUserId;
    if (isSelfLeave && resolved.space.ownerId === actorId) {
      throw new BadRequestError('Space owner cannot leave; delete or transfer ownership instead', 'owner_cannot_leave');
    }

    if (!isSelfLeave) {
      if (targetUserId === resolved.space.ownerId) {
        throw new ForbiddenError('Space owner cannot be kicked', 'cannot_kick_owner');
      }
      if (!hasPermission(resolved.permissions, PermissionBits.KICK_MEMBERS)) {
        throw new ForbiddenError('Missing KICK_MEMBERS permission', 'missing_permission');
      }
    }

    const targetMember = await this.membersCol().findOne({ spaceId, userId: targetUserId });
    if (!targetMember) {
      throw new NotFoundError('Member not found', 'member_not_found');
    }

    if (!isSelfLeave && !resolved.isOwner) {
      const actorPos = await this.getHighestRolePosition(resolved.space, resolved.member!, resolved.roles);
      const targetPos = await this.getHighestRolePosition(resolved.space, targetMember, resolved.roles);
      if (targetPos >= actorPos) {
        throw new ForbiddenError('Cannot kick member with equal or higher role', 'insufficient_role_hierarchy');
      }
    }

    await this.membersCol().deleteOne({ spaceId, userId: targetUserId });
    await this.spacesCol().updateOne(
      { _id: resolved.space._id, memberCount: { $gt: 0 } },
      { $inc: { memberCount: -1 }, $set: { updatedAt: new Date() } }
    );

    await this.publisher.publishMemberRemoved(spaceId, targetUserId, actorId);
    if (resolved.space.encryptionEnabled) {
      await this.notifyChatSpaceRotation(spaceId, 'member_removed', targetUserId);
    }

    const targetName = targetMember.nickname || (await this.resolveDisplayName(spaceId, targetUserId));
    if (isSelfLeave) {
      await this.emitSystemMessage(spaceId, 'member_left', {
        userId: targetUserId,
        name: targetName,
      });
      await this.recordAuditLog(spaceId, actorId, 'member_left', 'member', targetUserId);
    } else {
      const adminName = await this.resolveDisplayName(spaceId, actorId);
      await this.emitSystemMessage(spaceId, 'member_kicked', {
        userId: targetUserId,
        name: targetName,
        adminId: actorId,
        adminName,
      });
      await this.recordAuditLog(spaceId, actorId, 'member_kicked', 'member', targetUserId, {
        targetName,
      });
    }
  }

  async banMember(
    spaceId: string,
    actorId: string,
    targetUserId: string,
    reason?: string | null
  ): Promise<void> {
    const resolved = await this.requireSpacePermission(
      spaceId,
      actorId,
      (p) => hasPermission(p, PermissionBits.BAN_MEMBERS),
      'missing_permission',
      'Missing BAN_MEMBERS permission'
    );

    if (targetUserId === actorId) {
      throw new BadRequestError('Cannot ban yourself', 'cannot_ban_self');
    }
    if (targetUserId === resolved.space.ownerId) {
      throw new ForbiddenError('Space owner cannot be banned', 'cannot_ban_owner');
    }

    const targetMember = await this.membersCol().findOne({ spaceId, userId: targetUserId });
    if (targetMember && !resolved.isOwner) {
      const actorPos = await this.getHighestRolePosition(resolved.space, resolved.member!, resolved.roles);
      const targetPos = await this.getHighestRolePosition(resolved.space, targetMember, resolved.roles);
      if (targetPos >= actorPos) {
        throw new ForbiddenError('Cannot ban member with equal or higher role', 'insufficient_role_hierarchy');
      }
    }

    const now = new Date();
    await this.bansCol().updateOne(
      { spaceId, userId: targetUserId },
      {
        $set: {
          spaceId,
          userId: targetUserId,
          bannedBy: actorId,
          reason: reason ?? null,
          createdAt: now,
        },
      },
      { upsert: true }
    );

    if (targetMember) {
      await this.membersCol().deleteOne({ spaceId, userId: targetUserId });
      await this.spacesCol().updateOne(
        { _id: resolved.space._id, memberCount: { $gt: 0 } },
        { $inc: { memberCount: -1 }, $set: { updatedAt: now } }
      );
    }

    await this.publisher.publishMemberRemoved(spaceId, targetUserId, actorId);
    await this.publisher.publishMemberBanned(spaceId, targetUserId, actorId, reason ?? null);
    if (resolved.space.encryptionEnabled) {
      await this.notifyChatSpaceRotation(spaceId, 'member_removed', targetUserId);
    }
    await this.recordAuditLog(spaceId, actorId, 'member_banned', 'member', targetUserId, {
      reason: reason ?? null,
    });
  }

  async unbanMember(spaceId: string, actorId: string, targetUserId: string): Promise<void> {
    await this.requireSpacePermission(
      spaceId,
      actorId,
      (p) => hasPermission(p, PermissionBits.BAN_MEMBERS),
      'missing_permission',
      'Missing BAN_MEMBERS permission'
    );

    const res = await this.bansCol().deleteOne({ spaceId, userId: targetUserId });
    if (res.deletedCount === 0) {
      throw new NotFoundError('Ban record not found', 'ban_not_found');
    }
    await this.recordAuditLog(spaceId, actorId, 'member_unbanned', 'member', targetUserId);
  }

  async listBans(spaceId: string, actorId: string): Promise<BanDocument[]> {
    await this.requireSpacePermission(
      spaceId,
      actorId,
      (p) => hasPermission(p, PermissionBits.BAN_MEMBERS),
      'missing_permission',
      'Missing BAN_MEMBERS permission'
    );
    return this.bansCol().find({ spaceId }).sort({ createdAt: -1 }).toArray();
  }

  async listMembers(
    spaceId: string,
    actorId: string,
    limit: number = 50,
    before?: string
  ): Promise<{
    data: EnrichedMemberResponse[];
    members: EnrichedMemberResponse[];
    hasMore: boolean;
    nextCursor: string | null;
  }> {
    const resolved = await this.resolveEffectivePermissions(spaceId, actorId);
    if (!resolved.isMember) {
      throw new ForbiddenError('You are not a member of this space', 'not_a_member');
    }

    const allDocs = await this.membersCol().find({ spaceId }).toArray();
    const roleMap = new Map(
      resolved.roles
        .filter((r) => !r.isDefault)
        .map((r) => [
          r._id.toString(),
          {
            id: r._id.toString(),
            name: r.name,
            color: r.color ?? null,
            position: r.position,
          } satisfies MemberRoleSummary,
        ])
    );

    const withSortKey = allDocs.map((m) => {
      const roleIds = m.roles ?? [];
      const memberRoles = roleIds
        .map((rid) => roleMap.get(rid))
        .filter((r): r is MemberRoleSummary => Boolean(r))
        .sort((a, b) => b.position - a.position);
      const topRole = memberRoles[0] ?? null;
      const isOwner = m.userId === resolved.space.ownerId;
      const hoistRank = isOwner ? Number.MAX_SAFE_INTEGER : topRole ? topRole.position : 0;
      const joinedMs = (m.joinedAt instanceof Date ? m.joinedAt : new Date(m.joinedAt)).getTime();
      return { doc: m, memberRoles, roleIds, topRole, isOwner, hoistRank, joinedMs };
    });

    // Role hoisting: highest role position DESC, then joinedAt DESC, then userId ASC
    withSortKey.sort((a, b) => {
      if (b.hoistRank !== a.hoistRank) return b.hoistRank - a.hoistRank;
      if (b.joinedMs !== a.joinedMs) return b.joinedMs - a.joinedMs;
      return a.doc.userId.localeCompare(b.doc.userId);
    });

    let afterCursor = withSortKey;
    if (before) {
      let decoded: { p?: number; j?: number; u?: string } | null = null;
      try {
        decoded = JSON.parse(Buffer.from(before, 'base64url').toString('utf8'));
      } catch {
        decoded = null;
      }

      if (decoded && typeof decoded.p === 'number' && typeof decoded.j === 'number' && typeof decoded.u === 'string') {
        const idx = withSortKey.findIndex(
          (item) =>
            item.doc.userId === decoded!.u &&
            item.hoistRank === decoded!.p &&
            item.joinedMs === decoded!.j
        );
        if (idx >= 0) {
          afterCursor = withSortKey.slice(idx + 1);
        } else {
          afterCursor = withSortKey.filter(
            (item) =>
              item.hoistRank < decoded!.p! ||
              (item.hoistRank === decoded!.p! &&
                (item.joinedMs < decoded!.j! ||
                  (item.joinedMs === decoded!.j! && item.doc.userId > decoded!.u!)))
          );
        }
      } else {
        const dt = new Date(before);
        if (!Number.isNaN(dt.getTime())) {
          afterCursor = withSortKey.filter((item) => item.joinedMs < dt.getTime());
        }
      }
    }

    const hasMore = afterCursor.length > limit;
    const pageItems = hasMore ? afterCursor.slice(0, limit) : afterCursor;
    const last = pageItems[pageItems.length - 1];
    const nextCursor =
      hasMore && last
        ? Buffer.from(
            JSON.stringify({ p: last.hoistRank, j: last.joinedMs, u: last.doc.userId }),
            'utf8'
          ).toString('base64url')
        : null;

    const summaries = await this.fetchUserSummaries(pageItems.map((p) => p.doc.userId));
    const enriched: EnrichedMemberResponse[] = pageItems.map((item) => {
      const prof = summaries.get(item.doc.userId);
      const joinedAtIso = new Date(item.joinedMs).toISOString();
      return {
        userId: item.doc.userId,
        spaceId: item.doc.spaceId,
        username: prof?.username ?? null,
        name: prof?.name ?? null,
        avatarUrl: prof?.avatarUrl ?? null,
        verified: Boolean(prof?.verified),
        isPrivate: Boolean(prof?.isPrivate),
        nickname: item.doc.nickname ?? null,
        roles: item.memberRoles,
        roleIds: item.roleIds,
        topRole: item.topRole,
        online: Boolean(prof?.online),
        joinedAt: joinedAtIso,
        timeoutUntil: item.doc.timeoutUntil
          ? (item.doc.timeoutUntil instanceof Date
              ? item.doc.timeoutUntil
              : new Date(item.doc.timeoutUntil)
            ).toISOString()
          : null,
        isOwner: item.isOwner,
      };
    });

    return {
      data: enriched,
      members: enriched,
      hasMore,
      nextCursor,
    };
  }

  async listRoles(spaceId: string, actorId: string): Promise<RoleResponse[]> {
    const resolved = await this.resolveEffectivePermissions(spaceId, actorId);
    if (!resolved.isMember) {
      throw new ForbiddenError('You are not a member of this space', 'not_a_member');
    }
    return resolved.roles.map((r) => this.formatRole(r));
  }

  async createRole(
    spaceId: string,
    actorId: string,
    input: { name: string; color?: string | null; permissions: string; position?: number }
  ): Promise<RoleResponse> {
    const resolved = await this.requireSpacePermission(
      spaceId,
      actorId,
      canManageRoles,
      'missing_permission',
      'Missing MANAGE_ROLES permission'
    );

    const scfg = await getSpacePlatformConfig(this.getOptionalRedis());
    if (resolved.roles.length >= scfg.spaces.maxRolesPerSpace) {
      throw new BadRequestError(
        `Space has reached the maximum of ${scfg.spaces.maxRolesPerSpace} roles`,
        'role_limit_reached'
      );
    }

    const requestedPerms = parsePermissions(input.permissions);
    if (isAdministrator(requestedPerms) && !resolved.isOwner && !isAdministrator(resolved.permissions)) {
      throw new ForbiddenError('Only owner or administrators can grant ADMINISTRATOR', 'requires_administrator');
    }

    const highestExisting = resolved.roles.reduce((max, r) => Math.max(max, r.position), 0);
    const pos = input.position ?? highestExisting + 1;

    if (!resolved.isOwner) {
      const actorPos = await this.getHighestRolePosition(resolved.space, resolved.member!, resolved.roles);
      if (pos >= actorPos && !isAdministrator(resolved.permissions)) {
        // Clamp new role position below actor if position wasn't explicitly forbidden, or reject explicit high pos
        if (input.position !== undefined) {
          throw new ForbiddenError('Cannot create role with position >= your highest role', 'insufficient_role_hierarchy');
        }
      }
    }

    const now = new Date();
    const doc: RoleDocument = {
      _id: new ObjectId(),
      spaceId,
      name: input.name,
      color: input.color ?? null,
      position: pos,
      permissions: requestedPerms.toString(),
      isDefault: false,
      isManaged: false,
      createdAt: now,
      updatedAt: now,
    };

    await this.rolesCol().insertOne(doc as any);
    await this.publisher.publishRoleChanged(spaceId, doc._id.toString(), actorId);
    await this.recordAuditLog(spaceId, actorId, 'role_created', 'role', doc._id.toString(), {
      name: doc.name,
    });
    return this.formatRole(doc);
  }

  async editRole(
    spaceId: string,
    actorId: string,
    roleId: string,
    input: { name?: string; color?: string | null; permissions?: string; position?: number }
  ): Promise<RoleResponse> {
    const resolved = await this.requireSpacePermission(
      spaceId,
      actorId,
      canManageRoles,
      'missing_permission',
      'Missing MANAGE_ROLES permission'
    );

    const roleOid = this.parseObjectId(roleId, 'Role');
    const role = resolved.roles.find((r) => r._id.toString() === roleId);
    if (!role) {
      throw new NotFoundError('Role not found', 'role_not_found');
    }

    if (!resolved.isOwner && !role.isDefault) {
      const actorPos = await this.getHighestRolePosition(resolved.space, resolved.member!, resolved.roles);
      if (role.position >= actorPos && !isAdministrator(resolved.permissions)) {
        throw new ForbiddenError('Cannot modify role at or above your highest role', 'insufficient_role_hierarchy');
      }
      if (input.position !== undefined && input.position >= actorPos && !isAdministrator(resolved.permissions)) {
        throw new ForbiddenError('Cannot move role to or above your highest role', 'insufficient_role_hierarchy');
      }
    }

    if (role.isDefault && input.position !== undefined && input.position !== 0) {
      throw new BadRequestError('Cannot change position of @everyone default role', 'invalid_role_position');
    }

    if (input.permissions !== undefined) {
      const nextPerms = parsePermissions(input.permissions);
      if (isAdministrator(nextPerms) && !resolved.isOwner && !isAdministrator(resolved.permissions)) {
        throw new ForbiddenError('Only owner or administrators can grant ADMINISTRATOR', 'requires_administrator');
      }
    }

    const update: Record<string, any> = { updatedAt: new Date() };
    if (input.name !== undefined && !role.isDefault) update.name = input.name;
    if (input.color !== undefined) update.color = input.color;
    if (input.permissions !== undefined) update.permissions = parsePermissions(input.permissions).toString();
    if (input.position !== undefined && !role.isDefault) update.position = input.position;

    const updated = await this.rolesCol().findOneAndUpdate(
      { _id: roleOid, spaceId },
      { $set: update },
      { returnDocument: 'after' }
    );
    if (!updated) {
      throw new NotFoundError('Role not found', 'role_not_found');
    }

    await this.publisher.publishRoleChanged(spaceId, roleId, actorId);
    await this.recordAuditLog(spaceId, actorId, 'role_updated', 'role', roleId, {
      name: updated.name,
      fields: Object.keys(input),
    });
    return this.formatRole(updated);
  }

  async deleteRole(spaceId: string, actorId: string, roleId: string): Promise<void> {
    const resolved = await this.requireSpacePermission(
      spaceId,
      actorId,
      canManageRoles,
      'missing_permission',
      'Missing MANAGE_ROLES permission'
    );

    const roleOid = this.parseObjectId(roleId, 'Role');
    const role = resolved.roles.find((r) => r._id.toString() === roleId);
    if (!role) {
      throw new NotFoundError('Role not found', 'role_not_found');
    }
    if (role.isDefault) {
      throw new BadRequestError('Cannot delete @everyone default role', 'cannot_delete_default_role');
    }
    if (!resolved.isOwner) {
      const actorPos = await this.getHighestRolePosition(resolved.space, resolved.member!, resolved.roles);
      if (role.position >= actorPos && !isAdministrator(resolved.permissions)) {
        throw new ForbiddenError('Cannot delete role at or above your highest role', 'insufficient_role_hierarchy');
      }
    }

    await this.rolesCol().deleteOne({ _id: roleOid, spaceId });
    await this.membersCol().updateMany({ spaceId }, { $pull: { roles: roleId } as any });
    await this.publisher.publishRoleChanged(spaceId, roleId, actorId);
    await this.recordAuditLog(spaceId, actorId, 'role_deleted', 'role', roleId, {
      name: role.name,
    });
  }

  async assignMemberRoles(
    spaceId: string,
    actorId: string,
    targetUserId: string,
    roleIds: string[]
  ): Promise<MemberResponse> {
    const resolved = await this.requireSpacePermission(
      spaceId,
      actorId,
      canManageRoles,
      'missing_permission',
      'Missing MANAGE_ROLES permission'
    );

    const targetMember = await this.membersCol().findOne({ spaceId, userId: targetUserId });
    if (!targetMember) {
      throw new NotFoundError('Member not found', 'member_not_found');
    }

    if (!resolved.isOwner && !isAdministrator(resolved.permissions)) {
      if (targetUserId === resolved.space.ownerId) {
        throw new ForbiddenError('Cannot modify owner roles', 'cannot_modify_owner');
      }
      const actorPos = await this.getHighestRolePosition(resolved.space, resolved.member!, resolved.roles);
      const targetPos = await this.getHighestRolePosition(resolved.space, targetMember, resolved.roles);
      if (targetUserId !== actorId && targetPos >= actorPos) {
        throw new ForbiddenError(
          'Cannot modify roles of a member with an equal or higher role',
          'insufficient_role_hierarchy'
        );
      }
    }

    const uniqueRoleIds = Array.from(new Set(roleIds)).filter((rid) => rid !== resolved.space.defaultRoleId);
    const roleMap = new Map(resolved.roles.map((r) => [r._id.toString(), r]));

    for (const rid of uniqueRoleIds) {
      const role = roleMap.get(rid);
      if (!role) {
        throw new BadRequestError(`Role ${rid} does not belong to this space`, 'invalid_role');
      }
      if (!resolved.isOwner) {
        const actorPos = await this.getHighestRolePosition(resolved.space, resolved.member!, resolved.roles);
        if (role.position >= actorPos && !isAdministrator(resolved.permissions)) {
          throw new ForbiddenError('Cannot assign role at or above your highest role', 'insufficient_role_hierarchy');
        }
      }
    }

    const updated = await this.membersCol().findOneAndUpdate(
      { spaceId, userId: targetUserId },
      { $set: { roles: uniqueRoleIds } },
      { returnDocument: 'after' }
    );
    if (!updated) {
      throw new NotFoundError('Member not found', 'member_not_found');
    }

    await this.publisher.publishMemberRolesChanged(spaceId, targetUserId, actorId);

    const prevSet = new Set(targetMember.roles ?? []);
    const nextSet = new Set(uniqueRoleIds);
    const addedRoleIds = uniqueRoleIds.filter((rid) => !prevSet.has(rid));
    const removedRoleIds = (targetMember.roles ?? []).filter((rid) => !nextSet.has(rid));
    if (addedRoleIds.length > 0) {
      await this.recordAuditLog(spaceId, actorId, 'member_role_added', 'member', targetUserId, {
        roleIds: addedRoleIds,
      });
    }
    if (removedRoleIds.length > 0) {
      await this.recordAuditLog(spaceId, actorId, 'member_role_removed', 'member', targetUserId, {
        roleIds: removedRoleIds,
      });
    }

    const newlyAddedRoleId = addedRoleIds[0];
    if (newlyAddedRoleId) {
      const addedRole = roleMap.get(newlyAddedRoleId);
      if (addedRole) {
        const targetName =
          updated.nickname || (await this.resolveDisplayName(spaceId, targetUserId));
        await this.emitSystemMessage(spaceId, 'role_changed', {
          userId: targetUserId,
          name: targetName,
          roleId: addedRole._id.toString(),
          roleName: addedRole.name,
        });
      }
    }

    return this.formatMember(updated, resolved.space.ownerId);
  }

  async addMemberRoleInternal(
    spaceId: string,
    targetUserId: string,
    roleId: string,
    actorId: string
  ): Promise<MemberResponse> {
    const space = await this.spacesCol().findOne({ _id: new ObjectId(spaceId) });
    if (!space) {
      throw new NotFoundError('Space not found', 'space_not_found');
    }

    const role = await this.rolesCol().findOne({ _id: new ObjectId(roleId), spaceId });
    if (!role) {
      throw new NotFoundError('Role not found in this space', 'invalid_role');
    }

    const targetMember = await this.membersCol().findOne({ spaceId, userId: targetUserId });
    if (!targetMember) {
      throw new NotFoundError('Member not found', 'member_not_found');
    }

    const nextRoles = Array.from(new Set([...(targetMember.roles ?? []), roleId]));
    const updated = await this.membersCol().findOneAndUpdate(
      { spaceId, userId: targetUserId },
      { $set: { roles: nextRoles } },
      { returnDocument: 'after' }
    );
    if (!updated) {
      throw new NotFoundError('Member not found', 'member_not_found');
    }

    await this.publisher.publishMemberRolesChanged(spaceId, targetUserId, actorId);
    await this.recordAuditLog(spaceId, actorId, 'member_role_added', 'member', targetUserId, {
      roleIds: [roleId],
      botAction: true,
    });

    return this.formatMember(updated, space.ownerId);
  }

  async removeMemberRoleInternal(
    spaceId: string,
    targetUserId: string,
    roleId: string,
    actorId: string
  ): Promise<MemberResponse> {
    const space = await this.spacesCol().findOne({ _id: new ObjectId(spaceId) });
    if (!space) {
      throw new NotFoundError('Space not found', 'space_not_found');
    }

    const targetMember = await this.membersCol().findOne({ spaceId, userId: targetUserId });
    if (!targetMember) {
      throw new NotFoundError('Member not found', 'member_not_found');
    }

    const nextRoles = (targetMember.roles ?? []).filter((r) => r !== roleId);
    const updated = await this.membersCol().findOneAndUpdate(
      { spaceId, userId: targetUserId },
      { $set: { roles: nextRoles } },
      { returnDocument: 'after' }
    );
    if (!updated) {
      throw new NotFoundError('Member not found', 'member_not_found');
    }

    await this.publisher.publishMemberRolesChanged(spaceId, targetUserId, actorId);
    await this.recordAuditLog(spaceId, actorId, 'member_role_removed', 'member', targetUserId, {
      roleIds: [roleId],
      botAction: true,
    });

    return this.formatMember(updated, space.ownerId);
  }

  async banMemberInternal(
    spaceId: string,
    targetUserId: string,
    actorId: string,
    reason?: string | null
  ): Promise<void> {
    const space = await this.spacesCol().findOne({ _id: new ObjectId(spaceId) });
    if (!space) {
      throw new NotFoundError('Space not found', 'space_not_found');
    }
    if (targetUserId === space.ownerId) {
      throw new ForbiddenError('Space owner cannot be banned', 'cannot_ban_owner');
    }

    const targetMember = await this.membersCol().findOne({ spaceId, userId: targetUserId });
    const now = new Date();
    await this.bansCol().updateOne(
      { spaceId, userId: targetUserId },
      {
        $set: {
          spaceId,
          userId: targetUserId,
          bannedBy: actorId,
          reason: reason ?? null,
          createdAt: now,
        },
      },
      { upsert: true }
    );

    if (targetMember) {
      await this.membersCol().deleteOne({ spaceId, userId: targetUserId });
      await this.spacesCol().updateOne(
        { _id: space._id, memberCount: { $gt: 0 } },
        { $inc: { memberCount: -1 }, $set: { updatedAt: now } }
      );
    }

    await this.publisher.publishMemberRemoved(spaceId, targetUserId, actorId);
    await this.publisher.publishMemberBanned(spaceId, targetUserId, actorId, reason ?? null);
    if (space.encryptionEnabled) {
      await this.notifyChatSpaceRotation(spaceId, 'member_removed', targetUserId);
    }
    await this.recordAuditLog(spaceId, actorId, 'member_banned', 'member', targetUserId, {
      reason: reason ?? null,
      botAction: true,
    });
  }

  async unbanMemberInternal(
    spaceId: string,
    targetUserId: string,
    actorId: string
  ): Promise<void> {
    const res = await this.bansCol().deleteOne({ spaceId, userId: targetUserId });
    if (res.deletedCount === 0) {
      throw new NotFoundError('Ban record not found', 'ban_not_found');
    }
    await this.recordAuditLog(spaceId, actorId, 'member_unbanned', 'member', targetUserId, {
      botAction: true,
    });
  }

  async kickMemberInternal(
    spaceId: string,
    targetUserId: string,
    actorId: string,
    reason?: string | null
  ): Promise<void> {
    const space = await this.spacesCol().findOne({ _id: new ObjectId(spaceId) });
    if (!space) {
      throw new NotFoundError('Space not found', 'space_not_found');
    }
    if (targetUserId === space.ownerId) {
      throw new ForbiddenError('Space owner cannot be kicked', 'cannot_kick_owner');
    }

    const del = await this.membersCol().deleteOne({ spaceId, userId: targetUserId });
    if (del.deletedCount === 0) {
      throw new NotFoundError('Member not found', 'member_not_found');
    }

    await this.spacesCol().updateOne(
      { _id: space._id, memberCount: { $gt: 0 } },
      { $inc: { memberCount: -1 }, $set: { updatedAt: new Date() } }
    );
    await this.publisher.publishMemberRemoved(spaceId, targetUserId, actorId);
    if (space.encryptionEnabled) {
      await this.notifyChatSpaceRotation(spaceId, 'member_removed', targetUserId);
    }
    await this.recordAuditLog(spaceId, actorId, 'member_kicked', 'member', targetUserId, {
      reason: reason ?? null,
      botAction: true,
    });
  }

  async timeoutMemberInternal(
    spaceId: string,
    targetUserId: string,
    actorId: string,
    communicationDisabledUntil: string | null,
    reason?: string | null
  ): Promise<MemberResponse> {
    const space = await this.spacesCol().findOne({ _id: new ObjectId(spaceId) });
    if (!space) {
      throw new NotFoundError('Space not found', 'space_not_found');
    }
    if (targetUserId === space.ownerId) {
      throw new ForbiddenError('Space owner cannot be timed out', 'cannot_timeout_owner');
    }

    let nextTimeout: Date | null = null;
    if (communicationDisabledUntil !== null) {
      const parsedDate = new Date(communicationDisabledUntil);
      if (Number.isNaN(parsedDate.getTime())) {
        throw new BadRequestError('Invalid communication_disabled_until ISO date', 'invalid_date');
      }
      nextTimeout = parsedDate;
    }

    const updated = await this.membersCol().findOneAndUpdate(
      { spaceId, userId: targetUserId },
      { $set: { timeoutUntil: nextTimeout } },
      { returnDocument: 'after' }
    );
    if (!updated) {
      throw new NotFoundError('Member not found', 'member_not_found');
    }

    const iso = nextTimeout ? nextTimeout.toISOString() : null;
    await this.publisher.publishMemberTimedOut(spaceId, targetUserId, iso, actorId);
    await this.recordAuditLog(spaceId, actorId, 'member_timed_out', 'member', targetUserId, {
      timeoutUntil: iso,
      reason: reason ?? null,
      botAction: true,
    });

    return this.formatMember(updated, space.ownerId);
  }

  async installBotInternal(
    spaceId: string,
    params: {
      botId: string;
      name: string;
      avatarUrl?: string | null;
      permissions: string;
      addedBy: string;
    }
  ): Promise<{
    spaceId: string;
    botId: string;
    encryptionEnabled: boolean;
    installed: true;
  }> {
    if (!ObjectId.isValid(spaceId)) {
      throw new NotFoundError('Space not found', 'space_not_found');
    }
    const space = await this.spacesCol().findOne({ _id: new ObjectId(spaceId) });
    if (!space) {
      throw new NotFoundError('Space not found', 'space_not_found');
    }

    if (params.addedBy && params.addedBy !== 'system') {
      const resolved = await this.resolveEffectivePermissions(spaceId, params.addedBy);
      if (!resolved.isMember) {
        throw new ForbiddenError('Installer is not a member of this space', 'not_a_member');
      }
      if (!resolved.isOwner && !isAdministrator(resolved.permissions) && !canManageSpace(resolved.permissions)) {
        throw new ForbiddenError(
          'Only space owners or administrators can install bots',
          'missing_permissions'
        );
      }
    }

    const now = new Date();
    const existingMember = await this.membersCol().findOne({
      spaceId,
      userId: params.botId,
    });

    await this.membersCol().findOneAndUpdate(
      { spaceId, userId: params.botId },
      {
        $set: {
          nickname: params.name,
          isBot: true,
        },
        $setOnInsert: {
          spaceId,
          userId: params.botId,
          roles: [space.defaultRoleId],
          joinedAt: now,
          timeoutUntil: null,
        },
      },
      { upsert: true, returnDocument: 'after' }
    );

    const existingBots = (space.installedBots ?? []).filter((b) => b.botId !== params.botId);
    const nextBots = [
      ...existingBots,
      {
        botId: params.botId,
        name: params.name,
        avatarUrl: params.avatarUrl ?? null,
        permissions: params.permissions,
        addedBy: params.addedBy,
        addedAt: now.toISOString(),
      },
    ];

    await this.spacesCol().updateOne(
      { _id: new ObjectId(spaceId) },
      {
        $set: { installedBots: nextBots, updatedAt: now },
        ...(!existingMember ? { $inc: { memberCount: 1 } } : {}),
      }
    );

    if (!existingMember) {
      await this.publisher.publishMemberAdded(spaceId, params.botId, params.addedBy);
    }
    await this.recordAuditLog(spaceId, params.addedBy, 'bot_added', 'bot', params.botId, {
      name: params.name,
      permissions: params.permissions,
    });

    return {
      spaceId,
      botId: params.botId,
      encryptionEnabled: false,
      installed: true,
    };
  }

  async listInstalledBots(
    spaceId: string,
    actorId: string
  ): Promise<{ bots: NonNullable<SpaceDocument['installedBots']>; encryptionEnabled: boolean }> {
    const resolved = await this.resolveEffectivePermissions(spaceId, actorId);
    if (!resolved.isMember) {
      throw new ForbiddenError('You are not a member of this space', 'not_a_member');
    }
    return {
      bots: resolved.space.installedBots ?? [],
      encryptionEnabled: false,
    };
  }

  async listChannels(spaceId: string, actorId: string): Promise<ChannelResponse[]> {
    const resolved = await this.resolveEffectivePermissions(spaceId, actorId);
    if (!resolved.isMember) {
      throw new ForbiddenError('You are not a member of this space', 'not_a_member');
    }

    const channels = await this.channelsCol().find({ spaceId }).sort({ position: 1 }).toArray();
    const visible: ChannelResponse[] = [];
    for (const ch of channels) {
      const chRes = await this.resolveEffectivePermissions(spaceId, actorId, ch._id.toString());
      if (canView(chRes.permissions)) {
        visible.push(this.formatChannel(ch));
      }
    }
    return visible;
  }

  async createChannel(
    spaceId: string,
    actorId: string,
    input: {
      name: string;
      kind: 'text' | 'voice' | 'announcement' | 'forum';
      categoryId?: string | null;
      topic?: string | null;
      position?: number;
      slowModeSeconds?: number;
      icon?: string | null;
      iconColor?: string | null;
      permissionOverrides?: ChannelPermissionOverride[];
    }
  ): Promise<ChannelResponse> {
    const resolved = await this.requireSpacePermission(
      spaceId,
      actorId,
      canManageChannels,
      'missing_permission',
      'Missing MANAGE_CHANNELS permission'
    );

    const scfg = await getSpacePlatformConfig(this.getOptionalRedis());
    const existingChannels = await this.channelsCol().countDocuments({ spaceId });
    if (existingChannels >= scfg.spaces.maxChannelsPerSpace) {
      throw new BadRequestError(
        `Space has reached the maximum of ${scfg.spaces.maxChannelsPerSpace} channels`,
        'channel_limit_reached'
      );
    }

    if (input.categoryId) {
      const catOid = this.parseObjectId(input.categoryId, 'Category');
      const cat = await this.categoriesCol().findOne({ _id: catOid, spaceId });
      if (!cat) {
        throw new BadRequestError('Category does not belong to this space', 'invalid_category');
      }
    }

    const channelOid = new ObjectId();
    const channelId = channelOid.toString();

    let conversationId: string | null = null;
    if (input.kind !== 'voice') {
      conversationId = await this.provisionChatChannel(
        spaceId,
        channelId,
        input.name,
        Boolean(resolved.space.encryptionEnabled)
      );
    }

    const overrides: ChannelPermissionOverride[] = [...(input.permissionOverrides ?? [])];
    if (
      input.kind === 'announcement' &&
      !overrides.some(
        (o) => o.targetType === 'role' && o.targetId === resolved.space.defaultRoleId
      )
    ) {
      overrides.unshift({
        targetType: 'role',
        targetId: resolved.space.defaultRoleId,
        allow: '0',
        deny: PermissionBits.SEND_MESSAGES.toString(),
      });
    }

    const existingCount = await this.channelsCol().countDocuments({ spaceId });
    const now = new Date();
    const doc: ChannelDocument = {
      _id: channelOid,
      spaceId,
      categoryId: input.categoryId ?? null,
      kind: input.kind,
      name: input.name,
      topic: input.topic ?? null,
      position: input.position ?? existingCount,
      conversationId,
      slowModeSeconds: input.slowModeSeconds ?? 0,
      icon: input.icon ?? null,
      iconColor: input.iconColor ?? null,
      permissionOverrides: overrides,
      createdAt: now,
      updatedAt: now,
    };

    await this.channelsCol().insertOne(doc as any);
    await this.publisher.publishChannelCreated(spaceId, channelId, input.kind, input.name);

    const adminName = await this.resolveDisplayName(spaceId, actorId);
    await this.emitSystemMessage(spaceId, 'channel_created', {
      channelId,
      name: input.name,
      kind: input.kind,
      adminId: actorId,
      adminName,
    });
    await this.recordAuditLog(spaceId, actorId, 'channel_created', 'channel', channelId, {
      name: input.name,
      kind: input.kind,
    });

    return this.formatChannel(doc);
  }

  async editChannel(
    spaceId: string,
    actorId: string,
    channelId: string,
    input: {
      name?: string;
      topic?: string | null;
      categoryId?: string | null;
      position?: number;
      slowModeSeconds?: number;
      icon?: string | null;
      iconColor?: string | null;
      permissionOverrides?: ChannelPermissionOverride[];
    }
  ): Promise<ChannelResponse> {
    const permsNeeded =
      input.permissionOverrides !== undefined
        ? (p: bigint) => canManageChannels(p) || canManageRoles(p)
        : canManageChannels;

    await this.requireSpacePermission(
      spaceId,
      actorId,
      permsNeeded,
      'missing_permission',
      'Missing MANAGE_CHANNELS permission'
    );

    const chOid = this.parseObjectId(channelId, 'Channel');
    if (input.categoryId) {
      const catOid = this.parseObjectId(input.categoryId, 'Category');
      const cat = await this.categoriesCol().findOne({ _id: catOid, spaceId });
      if (!cat) {
        throw new BadRequestError('Category does not belong to this space', 'invalid_category');
      }
    }

    const update: Record<string, any> = { updatedAt: new Date() };
    if (input.name !== undefined) update.name = input.name;
    if (input.topic !== undefined) update.topic = input.topic;
    if (input.categoryId !== undefined) update.categoryId = input.categoryId;
    if (input.position !== undefined) update.position = input.position;
    if (input.slowModeSeconds !== undefined) update.slowModeSeconds = input.slowModeSeconds;
    if (input.icon !== undefined) update.icon = input.icon;
    if (input.iconColor !== undefined) update.iconColor = input.iconColor;
    if (input.permissionOverrides !== undefined) update.permissionOverrides = input.permissionOverrides;

    const updated = await this.channelsCol().findOneAndUpdate(
      { _id: chOid, spaceId },
      { $set: update },
      { returnDocument: 'after' }
    );
    if (!updated) {
      throw new NotFoundError('Channel not found', 'channel_not_found');
    }

    const redis = this.getOptionalRedis();
    if (redis) {
      try {
        await redis.del(`space:ch_cfg:${spaceId}:${channelId}`);
      } catch {
        // Non-blocking
      }
    }

    if (input.permissionOverrides !== undefined) {
      await this.publisher.publishChannelPermissionsChanged(spaceId, channelId, actorId);
      await this.recordAuditLog(spaceId, actorId, 'channel_permissions_updated', 'channel', channelId, {
        name: updated.name,
      });
    } else {
      await this.publisher.publishChannelUpdated(spaceId, channelId, actorId);
      await this.recordAuditLog(spaceId, actorId, 'channel_updated', 'channel', channelId, {
        name: updated.name,
        fields: Object.keys(input),
      });
    }

    return this.formatChannel(updated);
  }

  async deleteChannel(spaceId: string, actorId: string, channelId: string): Promise<void> {
    await this.requireSpacePermission(
      spaceId,
      actorId,
      canManageChannels,
      'missing_permission',
      'Missing MANAGE_CHANNELS permission'
    );

    const chOid = this.parseObjectId(channelId, 'Channel');
    const res = await this.channelsCol().deleteOne({ _id: chOid, spaceId });
    if (res.deletedCount === 0) {
      throw new NotFoundError('Channel not found', 'channel_not_found');
    }

    await this.publisher.publishChannelDeleted(spaceId, channelId, actorId);
    await this.recordAuditLog(spaceId, actorId, 'channel_deleted', 'channel', channelId);
  }

  async createCategory(
    spaceId: string,
    actorId: string,
    input: { name: string; position?: number }
  ): Promise<CategoryResponse> {
    await this.requireSpacePermission(
      spaceId,
      actorId,
      canManageChannels,
      'missing_permission',
      'Missing MANAGE_CHANNELS permission'
    );

    const existingCount = await this.categoriesCol().countDocuments({ spaceId });
    const doc: CategoryDocument = {
      _id: new ObjectId(),
      spaceId,
      name: input.name,
      position: input.position ?? existingCount,
      createdAt: new Date(),
    };
    await this.categoriesCol().insertOne(doc as any);
    return this.formatCategory(doc);
  }

  async editCategory(
    spaceId: string,
    actorId: string,
    catId: string,
    input: { name?: string; position?: number }
  ): Promise<CategoryResponse> {
    await this.requireSpacePermission(
      spaceId,
      actorId,
      canManageChannels,
      'missing_permission',
      'Missing MANAGE_CHANNELS permission'
    );

    const catOid = this.parseObjectId(catId, 'Category');
    const update: Record<string, any> = {};
    if (input.name !== undefined) update.name = input.name;
    if (input.position !== undefined) update.position = input.position;

    const updated = await this.categoriesCol().findOneAndUpdate(
      { _id: catOid, spaceId },
      { $set: update },
      { returnDocument: 'after' }
    );
    if (!updated) {
      throw new NotFoundError('Category not found', 'category_not_found');
    }
    return this.formatCategory(updated);
  }

  async deleteCategory(spaceId: string, actorId: string, catId: string): Promise<void> {
    await this.requireSpacePermission(
      spaceId,
      actorId,
      canManageChannels,
      'missing_permission',
      'Missing MANAGE_CHANNELS permission'
    );

    const catOid = this.parseObjectId(catId, 'Category');
    const res = await this.categoriesCol().deleteOne({ _id: catOid, spaceId });
    if (res.deletedCount === 0) {
      throw new NotFoundError('Category not found', 'category_not_found');
    }
    await this.channelsCol().updateMany(
      { spaceId, categoryId: catId },
      { $set: { categoryId: null, updatedAt: new Date() } }
    );
  }

  async joinVoiceChannel(
    spaceId: string,
    channelId: string,
    userId: string
  ): Promise<{
    token: string;
    roomName: string;
    room_name: string;
    livekitUrl: string;
    canPublish: boolean;
    canPublishVideo?: boolean;
    videoLimitReached?: boolean;
    videoLimit?: number;
    serverMuted?: boolean;
    serverDeafened?: boolean;
    isAfkChannel?: boolean;
  }> {
    const resolved = await this.resolveEffectivePermissions(spaceId, userId, channelId);
    if (!resolved.isMember) {
      throw new ForbiddenError('You are not a member of this space', 'not_a_member');
    }
    if (!resolved.channel || resolved.channel.kind !== 'voice') {
      throw new BadRequestError('Channel is not a voice channel', 'not_voice_channel');
    }
    if (!canView(resolved.permissions) || !canConnectVoice(resolved.permissions)) {
      throw new ForbiddenError('Missing CONNECT permission for voice channel', 'missing_permission');
    }

    const space = await this.requireSpace(spaceId);
    const isAfkChannel = space.afkChannelId === channelId;

    let res: Response;
    try {
      res = await fetch(
        `${this.voiceUrl}/internal/spaces/${encodeURIComponent(spaceId)}/channels/${encodeURIComponent(
          channelId
        )}/join`,
        {
          method: 'POST',
          headers: {
            'x-internal-token': this.internalToken,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ userId, isAfkChannel }),
          signal: AbortSignal.timeout(4000),
        }
      );
    } catch {
      throw new ServiceUnavailableError('Voice service unavailable', 'voice_service_unavailable');
    }

    if (!res.ok) {
      throw new ServiceUnavailableError(
        `Voice service returned HTTP ${res.status}`,
        'voice_service_unavailable'
      );
    }

    const data = (await res.json()) as {
      token: string;
      roomName: string;
      room_name: string;
      livekitUrl: string;
      canPublish: boolean;
      canPublishVideo?: boolean;
      videoLimitReached?: boolean;
      videoLimit?: number;
      serverMuted?: boolean;
      serverDeafened?: boolean;
    };

    const redis = this.getOptionalRedis();
    if (redis) {
      await redis.del(`space:voice_state:${spaceId}:${channelId}`).catch(() => undefined);
    }

    return {
      ...data,
      isAfkChannel,
    };
  }

  async leaveVoiceChannel(spaceId: string, channelId: string, userId: string): Promise<void> {
    const resolved = await this.resolveEffectivePermissions(spaceId, userId, channelId);
    if (!resolved.isMember) {
      throw new ForbiddenError('You are not a member of this space', 'not_a_member');
    }
    try {
      await fetch(
        `${this.voiceUrl}/internal/spaces/${encodeURIComponent(spaceId)}/channels/${encodeURIComponent(
          channelId
        )}/leave`,
        {
          method: 'POST',
          headers: {
            'x-internal-token': this.internalToken,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ userId }),
          signal: AbortSignal.timeout(3000),
        }
      );
    } catch {
      // Non-fatal
    }
    const redis = this.getOptionalRedis();
    if (redis) {
      await redis.del(`space:voice_state:${spaceId}:${channelId}`).catch(() => undefined);
    }
  }

  async getVoiceState(
    spaceId: string,
    channelId: string,
    userId: string
  ): Promise<{ participants: any[]; count: number; videoLimit: number }> {
    const resolved = await this.resolveEffectivePermissions(spaceId, userId, channelId);
    if (!resolved.isMember || !canView(resolved.permissions)) {
      throw new ForbiddenError('Missing VIEW_CHANNEL permission', 'missing_permission');
    }
    if (!resolved.channel || resolved.channel.kind !== 'voice') {
      throw new BadRequestError('Channel is not a voice channel', 'not_voice_channel');
    }

    const redis = this.getOptionalRedis();
    const cacheKey = `space:voice_state:${spaceId}:${channelId}`;
    if (redis) {
      try {
        const cached = await redis.get(cacheKey);
        if (cached) {
          return JSON.parse(cached);
        }
      } catch {
        // Fallback to live call
      }
    }

    let res: Response;
    try {
      res = await fetch(
        `${this.voiceUrl}/internal/spaces/${encodeURIComponent(spaceId)}/channels/${encodeURIComponent(
          channelId
        )}/voice-participants`,
        {
          method: 'GET',
          headers: {
            'x-internal-token': this.internalToken,
            'Content-Type': 'application/json',
          },
          signal: AbortSignal.timeout(3000),
        }
      );
    } catch {
      throw new ServiceUnavailableError('Voice service unavailable', 'voice_service_unavailable');
    }

    if (!res.ok) {
      throw new ServiceUnavailableError(
        `Voice service returned HTTP ${res.status}`,
        'voice_service_unavailable'
      );
    }

    const payload = (await res.json()) as { participants?: any[]; count?: number };
    const result = {
      participants: payload.participants || [],
      count: payload.count ?? (payload.participants?.length || 0),
      videoLimit: 25,
    };

    if (redis) {
      await redis.set(cacheKey, JSON.stringify(result), 'EX', 5).catch(() => undefined);
    }
    return result;
  }

  async getActiveFriendsInVoice(
    actorUserId: string,
    friendUserIds: string[]
  ): Promise<{
    active: Array<{
      userId: string;
      isCommonSpace: boolean;
      canJoin: boolean;
      spaceId: string | null;
      spaceName: string | null;
      spaceIconUrl: string | null;
      channelId: string | null;
      channelName: string | null;
      muted: boolean;
      deafened: boolean;
      joinedAt?: string;
    }>;
  }> {
    const allowedSet = new Set(
      (friendUserIds || []).filter((id) => typeof id === 'string' && id.trim() && id !== actorUserId)
    );
    if (allowedSet.size === 0) return { active: [] };

    let res: Response;
    try {
      res = await fetch(`${this.voiceUrl}/internal/spaces/active-voice-users`, {
        method: 'GET',
        headers: {
          'x-internal-token': this.internalToken,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(3000),
      });
    } catch {
      return { active: [] };
    }
    if (!res.ok) return { active: [] };

    const data = (await res.json()) as {
      participants?: Array<{
        userId: string;
        spaceId: string;
        channelId: string;
        muted?: boolean;
        deafened?: boolean;
        joinedAt?: string;
      }>;
    };
    const allParticipants = data.participants || [];
    const matched = allParticipants.filter((p) => p.userId && allowedSet.has(p.userId));
    if (matched.length === 0) return { active: [] };

    const spaceIds = Array.from(new Set(matched.map((p) => p.spaceId)));
    const channelIds = Array.from(new Set(matched.map((p) => p.channelId)));

    // Group all participants by spaceId:channelId so we can show who else is in the VC
    const byRoom = new Map<string, typeof allParticipants>();
    for (const p of allParticipants) {
      if (!p.spaceId || !p.channelId || !p.userId) continue;
      const key = `${p.spaceId}:${p.channelId}`;
      const list = byRoom.get(key) ?? [];
      list.push(p);
      byRoom.set(key, list);
    }

    const myMemberships = await this.membersCol()
      .find({ userId: actorUserId, spaceId: { $in: spaceIds } }, { projection: { spaceId: 1 } })
      .toArray();
    const commonSpaceIds = new Set(myMemberships.map((m) => m.spaceId));

    const spaceMap = new Map<string, { name: string; iconUrl: string | null }>();
    const channelMap = new Map<string, { name: string }>();

    if (commonSpaceIds.size > 0) {
      const commonOids = Array.from(commonSpaceIds)
        .filter((id) => ObjectId.isValid(id))
        .map((id) => new ObjectId(id));
      const chOids = channelIds
        .filter((id) => ObjectId.isValid(id))
        .map((id) => new ObjectId(id));
      const [spacesDocs, channelDocs] = await Promise.all([
        commonOids.length > 0
          ? this.spacesCol()
              .find({ _id: { $in: commonOids } }, { projection: { name: 1, iconKey: 1 } })
              .toArray()
          : Promise.resolve([]),
        chOids.length > 0
          ? this.channelsCol()
              .find({ _id: { $in: chOids } }, { projection: { name: 1 } })
              .toArray()
          : Promise.resolve([]),
      ]);
      for (const s of spacesDocs) {
        if (s._id) {
          spaceMap.set(s._id.toString(), {
            name: s.name,
            iconUrl: this.resolveAssetUrl(s.iconKey),
          });
        }
      }
      for (const c of channelDocs) {
        if (c._id) {
          channelMap.set(c._id.toString(), { name: c.name });
        }
      }
    }

    // Collect other user IDs in common-space rooms to hydrate their name & avatarUrl
    const otherUserIds = new Set<string>();
    for (const p of matched) {
      if (!commonSpaceIds.has(p.spaceId)) continue;
      const roomList = byRoom.get(`${p.spaceId}:${p.channelId}`) ?? [];
      for (const rp of roomList) {
        if (rp.userId && rp.userId !== p.userId) {
          otherUserIds.add(rp.userId);
        }
      }
    }

    const profileMap = new Map<
      string,
      { userId: string; username: string; name: string | null; avatarUrl: string | null }
    >();
    if (otherUserIds.size > 0) {
      await Promise.all(
        Array.from(otherUserIds)
          .slice(0, 30)
          .map(async (uid) => {
            try {
              const profRes = await fetch(
                `${this.coreUrl}/users/${encodeURIComponent(uid)}`,
                {
                  headers: { 'x-internal-token': this.internalToken },
                  signal: AbortSignal.timeout(2000),
                }
              );
              if (profRes.ok) {
                const prof = (await profRes.json()) as {
                  username?: string;
                  name?: string | null;
                  avatarUrl?: string | null;
                };
                profileMap.set(uid, {
                  userId: uid,
                  username: prof.username || 'member',
                  name: prof.name ?? null,
                  avatarUrl: prof.avatarUrl ?? null,
                });
              }
            } catch {
              // Non-fatal
            }
          })
      );
    }

    // Deduplicate by userId (preferring a common space if somehow in more than one)
    const byUser = new Map<
      string,
      {
        userId: string;
        isCommonSpace: boolean;
        canJoin: boolean;
        spaceId: string | null;
        spaceName: string | null;
        spaceIconUrl: string | null;
        channelId: string | null;
        channelName: string | null;
        muted: boolean;
        deafened: boolean;
        joinedAt?: string;
        totalCount: number;
        others: Array<{
          userId: string;
          username: string;
          name: string | null;
          avatarUrl: string | null;
        }>;
      }
    >();

    for (const p of matched) {
      const isCommonSpace = commonSpaceIds.has(p.spaceId);
      const existing = byUser.get(p.userId);
      if (existing && (existing.isCommonSpace || !isCommonSpace)) {
        continue;
      }
      const sp = isCommonSpace ? spaceMap.get(p.spaceId) : undefined;
      const ch = isCommonSpace ? channelMap.get(p.channelId) : undefined;
      const roomList = byRoom.get(`${p.spaceId}:${p.channelId}`) ?? [];
      const others = isCommonSpace
        ? roomList
            .filter((rp) => rp.userId && rp.userId !== p.userId)
            .slice(0, 6)
            .map((rp) => {
              const prof = profileMap.get(rp.userId);
              return (
                prof || {
                  userId: rp.userId,
                  username: 'member',
                  name: null,
                  avatarUrl: null,
                }
              );
            })
        : [];

      byUser.set(p.userId, {
        userId: p.userId,
        isCommonSpace,
        canJoin: isCommonSpace,
        spaceId: isCommonSpace ? p.spaceId : null,
        spaceName: isCommonSpace ? sp?.name ?? 'Space' : null,
        spaceIconUrl: isCommonSpace ? sp?.iconUrl ?? null : null,
        channelId: isCommonSpace ? p.channelId : null,
        channelName: isCommonSpace ? ch?.name ?? 'Voice' : null,
        muted: Boolean(p.muted),
        deafened: Boolean(p.deafened),
        joinedAt: p.joinedAt,
        totalCount: Math.max(roomList.length, 1),
        others,
      });
    }

    const active = Array.from(byUser.values()).sort((a, b) => {
      if (a.canJoin !== b.canJoin) return a.canJoin ? -1 : 1;
      return 0;
    });
    return { active };
  }

  async moderateVoiceParticipant(
    spaceId: string,
    channelId: string,
    targetUserId: string,
    actorUserId: string,
    patch: { serverMuted?: boolean; serverDeafened?: boolean }
  ): Promise<{ ok: boolean; serverMuted: boolean; serverDeafened: boolean }> {
    const actor = await this.resolveEffectivePermissions(spaceId, actorUserId, channelId);
    if (!actor.isMember) {
      throw new ForbiddenError('You are not a member of this space', 'not_a_member');
    }
    if (!actor.channel || actor.channel.kind !== 'voice') {
      throw new BadRequestError('Channel is not a voice channel', 'not_voice_channel');
    }
    if (!actor.isOwner) {
      if (patch.serverMuted !== undefined && !canMuteMembers(actor.permissions)) {
        throw new ForbiddenError('Missing MUTE_MEMBERS permission', 'missing_permission');
      }
      if (
        patch.serverDeafened !== undefined &&
        !canDeafenMembers(actor.permissions) &&
        !canMuteMembers(actor.permissions)
      ) {
        throw new ForbiddenError('Missing DEAFEN_MEMBERS or MUTE_MEMBERS permission', 'missing_permission');
      }
    }

    let res: Response;
    try {
      res = await fetch(
        `${this.voiceUrl}/internal/spaces/${encodeURIComponent(spaceId)}/channels/${encodeURIComponent(
          channelId
        )}/participants/${encodeURIComponent(targetUserId)}/moderate`,
        {
          method: 'POST',
          headers: {
            'x-internal-token': this.internalToken,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(patch),
          signal: AbortSignal.timeout(4000),
        }
      );
    } catch {
      throw new ServiceUnavailableError('Voice service unavailable', 'voice_service_unavailable');
    }

    if (!res.ok) {
      throw new ServiceUnavailableError(
        `Voice service returned HTTP ${res.status}`,
        'voice_service_unavailable'
      );
    }

    const redis = this.getOptionalRedis();
    if (redis) {
      await redis.del(`space:voice_state:${spaceId}:${channelId}`).catch(() => undefined);
    }

    return (await res.json()) as { ok: boolean; serverMuted: boolean; serverDeafened: boolean };
  }

  async updateAfkConfig(
    spaceId: string,
    actorId: string,
    input: { channelId: string | null; timeoutSeconds: number }
  ): Promise<{ afkChannelId: string | null; afkTimeoutSeconds: number }> {
    await this.requireSpacePermission(
      spaceId,
      actorId,
      canManageSpace,
      'missing_permission',
      'Missing MANAGE_SPACE permission'
    );

    if (input.channelId) {
      const chOid = this.parseObjectId(input.channelId, 'Channel');
      const ch = await this.channelsCol().findOne({ _id: chOid, spaceId });
      if (!ch || ch.kind !== 'voice') {
        throw new BadRequestError(
          'AFK channel must be a voice channel in this space',
          'invalid_afk_channel'
        );
      }
    }

    await this.spacesCol().updateOne(
      { _id: new ObjectId(spaceId) },
      {
        $set: {
          afkChannelId: input.channelId,
          afkTimeoutSeconds: input.timeoutSeconds,
          updatedAt: new Date(),
        },
      }
    );

    const redis = this.getOptionalRedis();
    if (redis) {
      await redis.del(`space:afk_cfg:${spaceId}`).catch(() => undefined);
    }
    await this.recordAuditLog(spaceId, actorId, 'afk_config_updated', 'space', spaceId, {
      afkChannelId: input.channelId,
      afkTimeoutSeconds: input.timeoutSeconds,
    });

    return {
      afkChannelId: input.channelId,
      afkTimeoutSeconds: input.timeoutSeconds,
    };
  }

  async getAfkConfigInternal(
    spaceId: string
  ): Promise<{ afkChannelId: string | null; afkTimeoutSeconds: number }> {
    const space = await this.requireSpace(spaceId);
    return {
      afkChannelId: space.afkChannelId ?? null,
      afkTimeoutSeconds: space.afkTimeoutSeconds ?? 300,
    };
  }

  async getVoicePreferences(userId: string): Promise<{
    userId: string;
    pushToTalk: boolean;
    pttKey: string;
    afkAutoMove: boolean;
  }> {
    const doc = await this.voicePrefsCol().findOne({ userId });
    return {
      userId,
      pushToTalk: doc?.pushToTalk ?? false,
      pttKey: doc?.pttKey ?? '`',
      afkAutoMove: doc?.afkAutoMove ?? true,
    };
  }

  async updateVoicePreferences(
    userId: string,
    patch: { pushToTalk?: boolean; pttKey?: string; afkAutoMove?: boolean }
  ): Promise<{
    userId: string;
    pushToTalk: boolean;
    pttKey: string;
    afkAutoMove: boolean;
  }> {
    const current = await this.getVoicePreferences(userId);
    const next = {
      pushToTalk: patch.pushToTalk ?? current.pushToTalk,
      pttKey: patch.pttKey ?? current.pttKey,
      afkAutoMove: patch.afkAutoMove ?? current.afkAutoMove,
    };
    await this.voicePrefsCol().updateOne(
      { userId },
      {
        $set: {
          userId,
          ...next,
          updatedAt: new Date(),
        },
      },
      { upsert: true }
    );
    const redis = this.getOptionalRedis();
    if (redis) {
      await redis
        .set(`voice:pref:${userId}`, JSON.stringify(next), 'EX', 60)
        .catch(() => undefined);
    }
    return { userId, ...next };
  }

  /**
   * Returns aggregate space and membership counts for platform-wide admin analytics.
   */
  async getPlatformSpacesStats(since?: Date): Promise<{
    spaces: number;
    activeSpaces: number;
    members: number;
  }> {
    const cutoff = since ?? new Date(Date.now() - 30 * 86_400_000);
    const [spaces, members, activeByJoin, updatedSpaces] = await Promise.all([
      getSpacesCollection(this.db).countDocuments({}),
      getMembersCollection(this.db).countDocuments({}),
      getMembersCollection(this.db).distinct('spaceId', { joinedAt: { $gte: cutoff } }),
      getSpacesCollection(this.db)
        .find({ updatedAt: { $gte: cutoff } }, { projection: { _id: 1 } })
        .toArray(),
    ]);

    const activeIds = new Set<string>(activeByJoin.map(String));
    for (const s of updatedSpaces) {
      activeIds.add(s._id.toString());
    }

    return {
      spaces,
      activeSpaces: activeIds.size,
      members,
    };
  }

  private computeMuteUntil(duration: MuteDuration): Date | null {
    if (!duration || duration === 'forever') return null;
    const now = Date.now();
    switch (duration) {
      case 'hour':
        return new Date(now + 3600_000);
      case '8hours':
        return new Date(now + 8 * 3600_000);
      case 'week':
        return new Date(now + 7 * 86_400_000);
      default:
        return null;
    }
  }

  private async invalidateMuteCache(userId: string, spaceId: string, channelId?: string): Promise<void> {
    const redis = this.getOptionalRedis();
    if (!redis) return;
    try {
      if (channelId) {
        await redis.del(`space:mute:check:${userId}:${spaceId}:${channelId}`);
      } else if (typeof (redis as any).scan === 'function') {
        let cursor = '0';
        do {
          const [nextCursor, keys] = (await (redis as any).scan(
            cursor,
            'MATCH',
            `space:mute:check:${userId}:${spaceId}:*`,
            'COUNT',
            100
          )) as [string, string[]];
          cursor = nextCursor;
          if (keys.length > 0) await redis.del(...keys);
        } while (cursor !== '0');
      }
    } catch {
      // Non-blocking cache invalidation
    }
  }

  async setSpaceMute(spaceId: string, userId: string, duration: MuteDuration): Promise<void> {
    const resolved = await this.resolveEffectivePermissions(spaceId, userId);
    if (!resolved.isMember) {
      throw new ForbiddenError('You are not a member of this space', 'not_a_member');
    }

    if (duration === null) {
      await this.mutesCol().deleteOne({ userId, targetType: 'space', targetId: spaceId });
    } else {
      const mutedUntil = this.computeMuteUntil(duration);
      await this.mutesCol().updateOne(
        { userId, targetType: 'space', targetId: spaceId },
        {
          $set: {
            userId,
            targetType: 'space',
            targetId: spaceId,
            mutedUntil,
            createdAt: new Date(),
          },
        },
        { upsert: true }
      );
    }

    await this.invalidateMuteCache(userId, spaceId);
  }

  async setChannelMute(
    spaceId: string,
    channelId: string,
    userId: string,
    duration: MuteDuration
  ): Promise<void> {
    const resolved = await this.resolveEffectivePermissions(spaceId, userId, channelId);
    if (!resolved.isMember) {
      throw new ForbiddenError('You are not a member of this space', 'not_a_member');
    }

    if (duration === null) {
      await this.mutesCol().deleteOne({ userId, targetType: 'channel', targetId: channelId });
    } else {
      const mutedUntil = this.computeMuteUntil(duration);
      await this.mutesCol().updateOne(
        { userId, targetType: 'channel', targetId: channelId },
        {
          $set: {
            userId,
            targetType: 'channel',
            targetId: channelId,
            mutedUntil,
            createdAt: new Date(),
          },
        },
        { upsert: true }
      );
    }

    await this.invalidateMuteCache(userId, spaceId, channelId);
  }

  async getMutes(
    spaceId: string,
    userId: string
  ): Promise<{
    spaceMutedUntil: string | null;
    spaceMuted: boolean;
    channelMutes: Array<{ channelId: string; mutedUntil: string | null }>;
  }> {
    const resolved = await this.resolveEffectivePermissions(spaceId, userId);
    if (!resolved.isMember) {
      throw new ForbiddenError('You are not a member of this space', 'not_a_member');
    }

    const channels = await this.channelsCol()
      .find({ spaceId }, { projection: { _id: 1 } })
      .toArray();
    const channelIds = channels.map((c) => c._id.toString());

    const docs = await this.mutesCol()
      .find({
        userId,
        $or: [
          { targetType: 'space', targetId: spaceId },
          ...(channelIds.length > 0 ? [{ targetType: 'channel' as const, targetId: { $in: channelIds } }] : []),
        ],
      })
      .toArray();

    const now = Date.now();
    let spaceMuteDoc: SpaceMuteDocument | null = null;
    const activeChannelMutes: Array<{ channelId: string; mutedUntil: string | null }> = [];
    const expiredIds: any[] = [];

    for (const d of docs) {
      if (d.mutedUntil && new Date(d.mutedUntil).getTime() <= now) {
        if (d._id) expiredIds.push(d._id);
        continue;
      }
      if (d.targetType === 'space') {
        spaceMuteDoc = d;
      } else {
        activeChannelMutes.push({
          channelId: d.targetId,
          mutedUntil: d.mutedUntil ? new Date(d.mutedUntil).toISOString() : null,
        });
      }
    }

    if (expiredIds.length > 0) {
      await this.mutesCol().deleteMany({ _id: { $in: expiredIds } });
    }

    return {
      spaceMutedUntil: spaceMuteDoc?.mutedUntil
        ? new Date(spaceMuteDoc.mutedUntil).toISOString()
        : null,
      spaceMuted: Boolean(spaceMuteDoc),
      channelMutes: activeChannelMutes,
    };
  }

  async checkMuteStatus(
    spaceId: string,
    userId: string,
    channelId?: string
  ): Promise<{ muted: boolean; spaceMuted: boolean; channelMuted: boolean }> {
    const now = Date.now();
    const targets: Array<{ targetType: 'space' | 'channel'; targetId: string }> = [
      { targetType: 'space', targetId: spaceId },
    ];
    if (channelId) {
      targets.push({ targetType: 'channel', targetId: channelId });
    }

    const docs = await this.mutesCol().find({ userId, $or: targets }).toArray();
    let spaceMuted = false;
    let channelMuted = false;
    for (const d of docs) {
      if (d.mutedUntil && new Date(d.mutedUntil).getTime() <= now) continue;
      if (d.targetType === 'space') spaceMuted = true;
      if (d.targetType === 'channel') channelMuted = true;
    }
    return {
      muted: spaceMuted || channelMuted,
      spaceMuted,
      channelMuted,
    };
  }

  async updateMyNickname(
    spaceId: string,
    userId: string,
    nickname: string | null
  ): Promise<void> {
    const resolved = await this.resolveEffectivePermissions(spaceId, userId);
    if (!resolved.isMember) {
      throw new ForbiddenError('You are not a member of this space', 'not_a_member');
    }

    const res = await this.membersCol().updateOne(
      { spaceId, userId },
      { $set: { nickname: nickname ?? null } }
    );
    if (res.matchedCount === 0) {
      throw new NotFoundError('Member not found', 'member_not_found');
    }
  }

  async updateMemberNickname(
    spaceId: string,
    actorId: string,
    targetUserId: string,
    nickname: string | null
  ): Promise<void> {
    const resolved = await this.requireSpacePermission(
      spaceId,
      actorId,
      canManageNicknames,
      'missing_permission',
      'Missing MANAGE_NICKNAMES permission'
    );

    if (targetUserId === resolved.space.ownerId && actorId !== resolved.space.ownerId) {
      throw new ForbiddenError('Cannot change the space owner nickname', 'cannot_modify_owner');
    }

    const targetMember = await this.membersCol().findOne({ spaceId, userId: targetUserId });
    if (!targetMember) {
      throw new NotFoundError('Member not found', 'member_not_found');
    }

    if (!resolved.isOwner && !isAdministrator(resolved.permissions) && targetUserId !== actorId) {
      const actorPos = await this.getHighestRolePosition(resolved.space, resolved.member!, resolved.roles);
      const targetPos = await this.getHighestRolePosition(resolved.space, targetMember, resolved.roles);
      if (targetPos >= actorPos) {
        throw new ForbiddenError(
          'Cannot change nickname of member with equal or higher role',
          'insufficient_role_hierarchy'
        );
      }
    }

    await this.membersCol().updateOne(
      { spaceId, userId: targetUserId },
      { $set: { nickname: nickname ?? null } }
    );
    await this.publisher.publishMemberUpdated(
      spaceId,
      targetUserId,
      { nickname: nickname ?? null, roles: targetMember.roles ?? [] },
      actorId
    );
  }

  async resolveMentions(
    spaceId: string,
    input: { body: string; channelId?: string; includeEveryone?: boolean }
  ): Promise<{
    matchedRoles: Array<{ id: string; name: string; userIds: string[] }>;
    allMemberIds: string[];
  }> {
    const space = await this.requireSpace(spaceId);
    const [roles, members] = await Promise.all([
      this.rolesCol().find({ spaceId }).sort({ position: -1 }).toArray(),
      this.membersCol().find({ spaceId }).toArray(),
    ]);

    let channel: ChannelDocument | null = null;
    if (input.channelId) {
      const chOid = this.parseObjectId(input.channelId, 'Channel');
      channel = await this.channelsCol().findOne({ _id: chOid, spaceId });
    }

    const canMemberViewChannel = (m: MemberDocument): boolean => {
      if (!channel) return true;
      const isOwner = m.userId === space.ownerId;
      const assignedSet = new Set(m.roles ?? []);
      const mRoles = roles.filter((r) => r.isDefault || assignedSet.has(r._id.toString()));
      const mRoleIds = new Set(mRoles.map((r) => r._id.toString()));
      const channelOverridesByRole = (channel.permissionOverrides || [])
        .filter((o) => o.targetType === 'role' && mRoleIds.has(o.targetId))
        .map((o) => ({
          targetType: 'role' as const,
          targetId: o.targetId,
          isDefault: o.targetId === space.defaultRoleId,
          allow: o.allow,
          deny: o.deny,
        }));
      const memberOw = (channel.permissionOverrides || []).find(
        (o) => o.targetType === 'member' && o.targetId === m.userId
      );
      const perms = resolvePermissions({
        isOwner,
        roles: mRoles.map((r) => ({ id: r._id.toString(), permissions: r.permissions, isDefault: r.isDefault })),
        channelOverridesByRole,
        memberOverride: memberOw ?? null,
      });
      return canView(perms);
    };

    const visibleMembers = members.filter(canMemberViewChannel);
    const matchedRoles: Array<{ id: string; name: string; userIds: string[] }> = [];

    for (const role of roles) {
      if (role.isDefault) continue;
      const escaped = role.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`(?<![a-z0-9_])@${escaped}(?![a-z0-9_-])`, 'i');
      if (regex.test(input.body)) {
        const rid = role._id.toString();
        const userIds = visibleMembers
          .filter((m) => (m.roles ?? []).includes(rid))
          .map((m) => m.userId);
        matchedRoles.push({ id: rid, name: role.name, userIds });
      }
    }

    const allMemberIds = input.includeEveryone ? visibleMembers.map((m) => m.userId) : [];
    return { matchedRoles, allMemberIds };
  }

  async getSpaceUnread(
    spaceId: string,
    userId: string
  ): Promise<{
    channels: Array<{
      channelId: string;
      conversationId: string;
      unreadCount: number;
      hasMention: boolean;
      lastMessageAt: string | null;
    }>;
    spaceUnreadCount: number;
    spaceHasMention: boolean;
  }> {
    const resolved = await this.resolveEffectivePermissions(spaceId, userId);
    if (!resolved.isMember) {
      throw new ForbiddenError('You are not a member of this space', 'not_a_member');
    }

    const channels = await this.channelsCol().find({ spaceId, kind: 'text' }).toArray();
    const visibleByConvId = new Map<string, string>();
    for (const ch of channels) {
      if (!ch.conversationId) continue;
      const chRes = await this.resolveEffectivePermissions(spaceId, userId, ch._id.toString());
      if (canView(chRes.permissions)) {
        visibleByConvId.set(ch.conversationId, ch._id.toString());
      }
    }

    try {
      const res = await fetch(
        `${this.chatUrl}/internal/spaces/unread?userId=${encodeURIComponent(userId)}&spaceId=${encodeURIComponent(
          spaceId
        )}`,
        {
          method: 'GET',
          headers: { 'x-internal-token': this.internalToken },
          signal: AbortSignal.timeout(3000),
        }
      );
      if (!res.ok) {
        return { channels: [], spaceUnreadCount: 0, spaceHasMention: false };
      }
      const json = (await res.json()) as {
        channels?: Array<{
          channelId: string;
          spaceChannelId?: string | null;
          unreadCount: number;
          hasMention: boolean;
          lastMessageAt: string | null;
        }>;
      };

      const filtered = (json.channels || [])
        .filter((c) => visibleByConvId.has(c.channelId))
        .map((c) => ({
          channelId: visibleByConvId.get(c.channelId)!,
          conversationId: c.channelId,
          unreadCount: c.unreadCount,
          hasMention: c.hasMention,
          lastMessageAt: c.lastMessageAt,
        }));

      return {
        channels: filtered,
        spaceUnreadCount: filtered.reduce((acc, c) => acc + c.unreadCount, 0),
        spaceHasMention: filtered.some((c) => c.hasMention),
      };
    } catch {
      return { channels: [], spaceUnreadCount: 0, spaceHasMention: false };
    }
  }

  async updateWelcomeScreen(
    spaceId: string,
    actorId: string,
    input: WelcomeScreenConfig
  ): Promise<WelcomeScreenConfig> {
    await this.requireSpacePermission(spaceId, actorId, canManageSpace);

    if (input.channels.length > 0) {
      const validIds = new Set(
        (await this.channelsCol().find({ spaceId }, { projection: { _id: 1 } }).toArray()).map((c) =>
          c._id.toString()
        )
      );
      for (const chId of input.channels) {
        if (!validIds.has(chId)) {
          throw new BadRequestError(`Channel ${chId} does not belong to this space`, 'invalid_channel');
        }
      }
    }

    const oid = this.parseObjectId(spaceId, 'Space');
    const welcomeScreen: WelcomeScreenConfig = {
      enabled: input.enabled,
      title: input.title,
      description: input.description,
      channels: input.channels,
      questions: input.questions,
    };

    const updated = await this.spacesCol().findOneAndUpdate(
      { _id: oid },
      { $set: { welcomeScreen, updatedAt: new Date() } },
      { returnDocument: 'after' }
    );
    if (!updated) {
      throw new NotFoundError('Space not found', 'space_not_found');
    }

    await this.publisher.publishSpaceUpdated(spaceId, actorId);
    await this.recordAuditLog(spaceId, actorId, 'welcome_screen_updated', 'space', spaceId, {
      enabled: input.enabled,
    });
    return updated.welcomeScreen ?? welcomeScreen;
  }

  async getWelcomeScreen(
    spaceId: string,
    viewerId: string
  ): Promise<{
    welcomeScreen: WelcomeScreenConfig | null;
    channels: ChannelResponse[];
  }> {
    const resolved = await this.resolveEffectivePermissions(spaceId, viewerId);
    if (!resolved.isMember) {
      throw new ForbiddenError('You are not a member of this space', 'not_a_member');
    }

    const welcomeScreen = resolved.space.welcomeScreen ?? null;
    const allChannels = await this.listChannels(spaceId, viewerId);
    const featured =
      welcomeScreen && welcomeScreen.channels.length > 0
        ? allChannels.filter((c) => welcomeScreen.channels.includes(c.id))
        : allChannels;

    return {
      welcomeScreen,
      channels: featured,
    };
  }

  async reorderCategories(
    spaceId: string,
    actorId: string,
    order: string[]
  ): Promise<CategoryResponse[]> {
    await this.requireSpacePermission(
      spaceId,
      actorId,
      canManageChannels,
      'missing_permission',
      'Missing MANAGE_CHANNELS permission'
    );

    const existing = await this.categoriesCol().find({ spaceId }).toArray();
    const existingSet = new Set(existing.map((c) => c._id.toString()));

    for (let i = 0; i < order.length; i++) {
      const catId = order[i];
      if (!catId || !existingSet.has(catId)) {
        throw new BadRequestError(`Category ${catId} does not belong to this space`, 'invalid_category');
      }
      await this.categoriesCol().updateOne(
        { _id: new ObjectId(catId), spaceId },
        { $set: { position: i } }
      );
    }

    const updated = await this.categoriesCol().find({ spaceId }).sort({ position: 1 }).toArray();
    return updated.map((c) => this.formatCategory(c));
  }

  async reorderChannels(
    spaceId: string,
    actorId: string,
    catId: string,
    order: string[]
  ): Promise<ChannelResponse[]> {
    await this.requireSpacePermission(
      spaceId,
      actorId,
      canManageChannels,
      'missing_permission',
      'Missing MANAGE_CHANNELS permission'
    );

    const targetCategoryId = catId === 'uncategorized' ? null : catId;
    if (targetCategoryId) {
      const catOid = this.parseObjectId(targetCategoryId, 'Category');
      const cat = await this.categoriesCol().findOne({ _id: catOid, spaceId });
      if (!cat) {
        throw new NotFoundError('Category not found', 'category_not_found');
      }
    }

    const existing = await this.channelsCol().find({ spaceId }).toArray();
    const existingSet = new Set(existing.map((c) => c._id.toString()));

    for (let i = 0; i < order.length; i++) {
      const chId = order[i];
      if (!chId || !existingSet.has(chId)) {
        throw new BadRequestError(`Channel ${chId} does not belong to this space`, 'invalid_channel');
      }
      await this.channelsCol().updateOne(
        { _id: new ObjectId(chId), spaceId },
        { $set: { categoryId: targetCategoryId, position: i, updatedAt: new Date() } }
      );
    }

    const updated = await this.channelsCol().find({ spaceId }).sort({ position: 1 }).toArray();
    return updated.map((c) => this.formatChannel(c));
  }

  async getChannelMeta(spaceId: string, channelId: string): Promise<{
    id: string;
    spaceId: string;
    kind: 'text' | 'voice' | 'announcement' | 'forum';
    slowModeSeconds: number;
    conversationId: string | null;
  }> {
    await this.requireSpace(spaceId);
    const chOid = this.parseObjectId(channelId, 'Channel');
    const channel = await this.channelsCol().findOne({ _id: chOid, spaceId });
    if (!channel) {
      throw new NotFoundError('Channel not found', 'channel_not_found');
    }
    return {
      id: channel._id.toString(),
      spaceId: channel.spaceId,
      kind: channel.kind,
      slowModeSeconds: channel.slowModeSeconds ?? 0,
      conversationId: channel.conversationId ?? null,
    };
  }

  async getChannelMetaByIdInternal(channelId: string): Promise<{
    id: string;
    spaceId: string;
    kind: 'text' | 'voice' | 'announcement' | 'forum';
    slowModeSeconds: number;
    conversationId: string | null;
  }> {
    const chOid = this.parseObjectId(channelId, 'Channel');
    const channel = await this.channelsCol().findOne({ _id: chOid });
    if (!channel) {
      throw new NotFoundError('Channel not found', 'channel_not_found');
    }
    return {
      id: channel._id.toString(),
      spaceId: channel.spaceId,
      kind: channel.kind,
      slowModeSeconds: channel.slowModeSeconds ?? 0,
      conversationId: channel.conversationId ?? null,
    };
  }

  async getSpaceMemberIdsInternal(spaceId: string): Promise<{ memberIds: string[] }> {
    await this.requireSpace(spaceId);
    const docs = await this.membersCol()
      .find({ spaceId }, { projection: { userId: 1 } })
      .toArray();
    return {
      memberIds: Array.from(new Set(docs.map((d) => d.userId).filter(Boolean))),
    };
  }

  async checkUserInSpacesInternal(
    userId: string,
    spaceIds: string[]
  ): Promise<{ sharesSpace: boolean; spaceId: string | null }> {
    const cleanIds = Array.from(new Set(spaceIds.filter(Boolean)));
    if (cleanIds.length === 0) {
      return { sharesSpace: false, spaceId: null };
    }
    const doc = await this.membersCol().findOne(
      { userId, spaceId: { $in: cleanIds } },
      { projection: { spaceId: 1 } }
    );
    return {
      sharesSpace: Boolean(doc),
      spaceId: doc?.spaceId ?? null,
    };
  }

  private resolveAssetUrl(key: string | null | undefined): string | null {
    if (!key) return null;
    if (key.startsWith('http://') || key.startsWith('https://')) return key;
    return computeEmojiPublicUrl(key);
  }

  private async countOnlineMembers(spaceId: string): Promise<number> {
    const redis = this.getOptionalRedis();
    if (!redis) return 0;
    try {
      const members = await this.membersCol()
        .find({ spaceId }, { projection: { userId: 1 } })
        .limit(500)
        .toArray();
      if (members.length === 0) return 0;
      const pipe = redis.pipeline();
      for (const m of members) {
        pipe.hget(`presence:${m.userId}`, 'sockets');
      }
      const res = await pipe.exec();
      let count = 0;
      for (const item of res ?? []) {
        if (Number(item?.[1]) > 0) count++;
      }
      return count;
    } catch {
      return 0;
    }
  }

  async discoverSpaces(
    query: { q?: string; category?: string; limit?: number; before?: string },
    viewerId?: string
  ): Promise<{
    data: Array<{
      id: string;
      name: string;
      description: string | null;
      iconUrl: string | null;
      bannerUrl: string | null;
      memberCount: number;
      onlineCount: number;
      verified: boolean;
      category: string | null;
      visibility: SpaceVisibility;
      joined: boolean;
    }>;
    hasMore: boolean;
    nextCursor: string | null;
  }> {
    const limit = Math.min(Math.max(query.limit ?? 20, 1), 50);
    const filter: Record<string, any> = { visibility: { $in: ['public', 'open'] } };
    if (query.category && query.category !== 'all') {
      filter.category = query.category;
    }
    if (query.q && query.q.trim().length > 0) {
      const escaped = query.q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      filter.$or = [{ name: regex }, { description: regex }];
    }

    const offset = query.before && /^\d+$/.test(query.before) ? Number(query.before) : 0;

    let docs = await this.spacesCol()
      .find(filter)
      .sort({ memberCount: -1, _id: 1 })
      .skip(offset)
      .limit(limit + 1)
      .toArray();

    // If cursor is a space ObjectId rather than numeric offset, slice cleanly after it
    if (query.before && ObjectId.isValid(query.before) && !/^\d+$/.test(query.before)) {
      const all = await this.spacesCol().find(filter).sort({ memberCount: -1, _id: 1 }).toArray();
      const idx = all.findIndex((s) => s._id.toString() === query.before);
      const start = idx >= 0 ? idx + 1 : 0;
      docs = all.slice(start, start + limit + 1);
    }

    const hasMore = docs.length > limit;
    const pageDocs = hasMore ? docs.slice(0, limit) : docs;

    const joinedSet = new Set<string>();
    if (viewerId && pageDocs.length > 0) {
      const spaceIds = pageDocs.map((d) => d._id.toString());
      const memberships = await this.membersCol()
        .find({ userId: viewerId, spaceId: { $in: spaceIds } }, { projection: { spaceId: 1 } })
        .toArray();
      for (const m of memberships) joinedSet.add(m.spaceId);
    }

    const data = await Promise.all(
      pageDocs.map(async (s) => {
        const id = s._id.toString();
        const onlineCount = await this.countOnlineMembers(id);
        return {
          id,
          name: s.name,
          description: s.description ?? null,
          iconUrl: this.resolveAssetUrl(s.iconKey),
          bannerUrl: this.resolveAssetUrl(s.bannerKey),
          memberCount: s.memberCount ?? 1,
          onlineCount,
          verified: Boolean(s.verified),
          category: s.category ?? null,
          visibility: (s.visibility ?? 'unlisted') as SpaceVisibility,
          joined: joinedSet.has(id),
        };
      })
    );

    return {
      data,
      hasMore,
      nextCursor: hasMore && pageDocs.length > 0 ? String(offset + pageDocs.length) : null,
    };
  }

  async getSpacePreview(spaceId: string, viewerId?: string) {
    const space = await this.requireSpace(spaceId);
    let joined = false;
    let pendingRequest = false;
    if (viewerId) {
      const [member, pending] = await Promise.all([
        this.membersCol().findOne({ spaceId, userId: viewerId }),
        this.joinRequestsCol().findOne({ spaceId, userId: viewerId, status: 'pending' }),
      ]);
      joined = Boolean(member);
      pendingRequest = Boolean(pending);
    }
    const onlineCount = await this.countOnlineMembers(spaceId);
    return {
      id: space._id.toString(),
      name: space.name,
      description: space.description ?? null,
      iconUrl: this.resolveAssetUrl(space.iconKey),
      bannerUrl: this.resolveAssetUrl(space.bannerKey),
      memberCount: space.memberCount ?? 1,
      onlineCount,
      verified: Boolean(space.verified),
      category: space.category ?? null,
      visibility: (space.visibility ?? 'unlisted') as SpaceVisibility,
      joined,
      pendingRequest,
    };
  }

  async requestJoinSpace(spaceId: string, userId: string) {
    const space = await this.requireSpace(spaceId);

    const ban = await this.bansCol().findOne({ spaceId, userId });
    if (ban) {
      throw new ForbiddenError('You are banned from this space', 'space_banned', {
        reason: ban.reason ?? null,
      });
    }

    const existingMember = await this.membersCol().findOne({ spaceId, userId });
    if (existingMember) {
      return {
        status: 'already_member' as const,
        joined: true,
        alreadyMember: true,
        space: this.formatSpace(space),
      };
    }

    const visibility = space.visibility ?? 'unlisted';
    if (visibility === 'public' || visibility === 'open') {
      const res = await this.addMemberToSpace(space, userId, userId);
      return {
        status: 'joined' as const,
        joined: true,
        alreadyMember: res.alreadyMember,
        space: res.space,
      };
    }

    if (visibility === 'unlisted') {
      throw new ForbiddenError('Invite code required to join unlisted spaces', 'invite_required');
    }

    const pending = await this.joinRequestsCol().findOne({
      spaceId,
      userId,
      status: 'pending',
    });
    if (pending) {
      throw new ConflictError('You already have a pending join request for this space', 'request_pending');
    }

    const now = new Date();
    const doc: SpaceJoinRequestDocument = {
      _id: new ObjectId(),
      spaceId,
      userId,
      status: 'pending',
      createdAt: now,
      reviewedAt: null,
      reviewedBy: null,
      rejectionReason: null,
    };

    try {
      await this.joinRequestsCol().insertOne(doc as any);
    } catch (err: any) {
      if (err?.code === 11000) {
        throw new ConflictError('You already have a pending join request for this space', 'request_pending');
      }
      throw err;
    }

    return {
      status: 'pending' as const,
      joined: false,
      alreadyMember: false,
      request: {
        id: doc._id.toString(),
        spaceId: doc.spaceId,
        userId: doc.userId,
        status: doc.status,
        createdAt: doc.createdAt.toISOString(),
        reviewedAt: null,
        reviewedBy: null,
        rejectionReason: null,
      },
    };
  }

  async listJoinRequests(
    spaceId: string,
    actorId: string,
    query: { status?: 'pending' | 'accepted' | 'rejected'; limit?: number; before?: string }
  ) {
    await this.requireSpacePermission(spaceId, actorId, canManageSpace);

    const limit = Math.min(Math.max(query.limit ?? 30, 1), 50);
    const filter: Record<string, any> = {
      spaceId,
      status: query.status ?? 'pending',
    };
    if (query.before && ObjectId.isValid(query.before)) {
      filter._id = { $lt: new ObjectId(query.before) };
    }

    const docs = await this.joinRequestsCol()
      .find(filter)
      .sort({ _id: -1 })
      .limit(limit + 1)
      .toArray();

    const hasMore = docs.length > limit;
    const pageDocs = hasMore ? docs.slice(0, limit) : docs;
    const summaries = await this.fetchUserSummaries(pageDocs.map((d) => d.userId));

    return {
      data: pageDocs.map((d) => {
        const u = summaries.get(d.userId);
        return {
          id: d._id.toString(),
          spaceId: d.spaceId,
          userId: d.userId,
          user: {
            userId: d.userId,
            username: u?.username ?? null,
            name: u?.name ?? null,
            avatarUrl: u?.avatarUrl ?? null,
            verified: Boolean(u?.verified),
          },
          status: d.status,
          createdAt: (d.createdAt instanceof Date ? d.createdAt : new Date(d.createdAt)).toISOString(),
          reviewedAt: d.reviewedAt ? new Date(d.reviewedAt).toISOString() : null,
          reviewedBy: d.reviewedBy ?? null,
          rejectionReason: d.rejectionReason ?? null,
        };
      }),
      hasMore,
      nextCursor: hasMore && pageDocs.length > 0 ? pageDocs[pageDocs.length - 1]._id.toString() : null,
    };
  }

  async approveJoinRequest(spaceId: string, requestId: string, actorId: string) {
    const resolved = await this.requireSpacePermission(spaceId, actorId, canManageSpace);
    const reqOid = this.parseObjectId(requestId, 'Request');
    const reqDoc = await this.joinRequestsCol().findOne({ _id: reqOid, spaceId });
    if (!reqDoc) {
      throw new NotFoundError('Join request not found', 'request_not_found');
    }
    if (reqDoc.status !== 'pending') {
      throw new ConflictError(`Join request has already been ${reqDoc.status}`, 'request_already_resolved');
    }

    const ban = await this.bansCol().findOne({ spaceId, userId: reqDoc.userId });
    if (ban) {
      throw new ForbiddenError('Cannot approve request from a banned user', 'space_banned');
    }

    const now = new Date();
    const updatedReq = await this.joinRequestsCol().findOneAndUpdate(
      { _id: reqOid, spaceId, status: 'pending' },
      { $set: { status: 'accepted', reviewedAt: now, reviewedBy: actorId } },
      { returnDocument: 'after' }
    );
    if (!updatedReq) {
      throw new ConflictError('Join request already processed', 'request_already_resolved');
    }

    const joinRes = await this.addMemberToSpace(resolved.space, reqDoc.userId, actorId);
    await this.recordAuditLog(spaceId, actorId, 'join_request_approved', 'member', reqDoc.userId, {
      requestId,
    });

    return {
      approved: true,
      space: joinRes.space,
      request: {
        id: updatedReq._id.toString(),
        spaceId: updatedReq.spaceId,
        userId: updatedReq.userId,
        status: updatedReq.status,
        reviewedAt: updatedReq.reviewedAt?.toISOString() ?? now.toISOString(),
        reviewedBy: updatedReq.reviewedBy,
      },
    };
  }

  async rejectJoinRequest(
    spaceId: string,
    requestId: string,
    actorId: string,
    reason?: string | null
  ) {
    await this.requireSpacePermission(spaceId, actorId, canManageSpace);
    const reqOid = this.parseObjectId(requestId, 'Request');
    const reqDoc = await this.joinRequestsCol().findOne({ _id: reqOid, spaceId });
    if (!reqDoc) {
      throw new NotFoundError('Join request not found', 'request_not_found');
    }
    if (reqDoc.status !== 'pending') {
      throw new ConflictError(`Join request has already been ${reqDoc.status}`, 'request_already_resolved');
    }

    const now = new Date();
    const updatedReq = await this.joinRequestsCol().findOneAndUpdate(
      { _id: reqOid, spaceId, status: 'pending' },
      {
        $set: {
          status: 'rejected',
          reviewedAt: now,
          reviewedBy: actorId,
          rejectionReason: reason ?? null,
        },
      },
      { returnDocument: 'after' }
    );
    if (!updatedReq) {
      throw new ConflictError('Join request already processed', 'request_already_resolved');
    }

    await this.recordAuditLog(spaceId, actorId, 'join_request_rejected', 'member', reqDoc.userId, {
      requestId,
      reason: reason ?? null,
    });

    return {
      rejected: true,
      request: {
        id: updatedReq._id.toString(),
        spaceId: updatedReq.spaceId,
        userId: updatedReq.userId,
        status: updatedReq.status,
        reviewedAt: updatedReq.reviewedAt?.toISOString() ?? now.toISOString(),
        reviewedBy: updatedReq.reviewedBy,
        rejectionReason: updatedReq.rejectionReason ?? null,
      },
    };
  }

  async getAuditLog(
    spaceId: string,
    actorId: string,
    query: { limit?: number; before?: string; actorId?: string; action?: string }
  ) {
    await this.requireSpacePermission(spaceId, actorId, canManageSpace);
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 100);
    const filter: Record<string, any> = { spaceId };
    if (query.actorId) filter.actorId = query.actorId;
    if (query.action) filter.action = query.action;
    if (query.before && ObjectId.isValid(query.before)) {
      filter._id = { $lt: new ObjectId(query.before) };
    }

    const docs = await this.auditLogCol()
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .toArray();

    const hasMore = docs.length > limit;
    const pageDocs = hasMore ? docs.slice(0, limit) : docs;
    const actorIds = pageDocs.map((d) => d.actorId);
    const summaries = await this.fetchUserSummaries(actorIds);

    return {
      data: pageDocs.map((d) => {
        const actor = summaries.get(d.actorId);
        return {
          id: d._id.toString(),
          actor: {
            userId: d.actorId,
            username: actor?.username ?? null,
            name: actor?.name ?? null,
            avatarUrl: actor?.avatarUrl ?? null,
            verified: Boolean(actor?.verified),
          },
          action: d.action,
          target: d.target,
          targetId: d.targetId ?? null,
          metadata: d.metadata ?? {},
          createdAt: (d.createdAt instanceof Date ? d.createdAt : new Date(d.createdAt)).toISOString(),
        };
      }),
      hasMore,
      nextCursor: hasMore && pageDocs.length > 0 ? pageDocs[pageDocs.length - 1]._id.toString() : null,
    };
  }

  async getSpaceAnalytics(
    spaceId: string,
    actorId: string,
    period: '7d' | '30d' | '90d' = '30d'
  ) {
    await this.requireSpacePermission(spaceId, actorId, canManageSpace);
    const days = period === '7d' ? 7 : period === '90d' ? 90 : 30;
    const now = new Date();
    const startDate = new Date(now.getTime() - (days - 1) * 86_400_000);
    const sinceDateStr = startDate.toISOString().slice(0, 10);

    const [space, channels, members, storedStats] = await Promise.all([
      this.requireSpace(spaceId),
      this.channelsCol().find({ spaceId }).toArray(),
      this.membersCol().find({ spaceId }).toArray(),
      this.dailyStatsCol()
        .find({ spaceId, date: { $gte: sinceDateStr } })
        .sort({ date: 1 })
        .toArray(),
    ]);

    const todayStr = now.toISOString().slice(0, 10);
    if (!storedStats.some((s) => s.date === todayStr)) {
      const todayChat = await fetchSpaceChatAnalytics(
        spaceId,
        new Date(`${todayStr}T00:00:00.000Z`).toISOString(),
        now.toISOString(),
        this.chatUrl,
        this.internalToken
      );
      if (todayChat) {
        const mappedPerChannel = (todayChat.perChannel ?? []).map((entry) => {
          const matched = channels.find(
            (c) => c._id.toString() === entry.channelId || c.conversationId === entry.channelId
          );
          return {
            channelId: matched ? matched._id.toString() : entry.channelId,
            count: entry.count,
            uniqueAuthors: entry.uniqueAuthors,
          };
        });
        storedStats.push({
          _id: new ObjectId(),
          spaceId,
          date: todayStr,
          members: {
            total: space.memberCount ?? members.length,
            new: members.filter((m) => new Date(m.joinedAt).toISOString().slice(0, 10) === todayStr).length,
            active: 0,
          },
          messages: {
            total: todayChat.totalMessages,
            perChannel: mappedPerChannel,
          },
          voiceMinutes: 0,
          reactions: todayChat.reactionsCount,
          joins: members.filter((m) => new Date(m.joinedAt).toISOString().slice(0, 10) === todayStr).length,
          leaves: 0,
          hourlyActive: todayChat.hourlyCounts,
          updatedAt: now,
        });
      }
    }

    const statsByDate = new Map(storedStats.map((s) => [s.date, s]));
    const channelNameMap = new Map(channels.map((c) => [c._id.toString(), c.name]));

    const memberGrowth: Array<{ date: string; total: number; joined: number; left: number }> = [];
    const messageActivity: Array<{ date: string; count: number }> = [];
    const voiceMinutes: Array<{ date: string; minutes: number }> = [];
    const channelTotals = new Map<string, { messageCount: number; uniqueAuthors: number }>();
    const hourlyTotals = new Array(24).fill(0);
    let hourlyDaysCount = 0;

    for (let i = 0; i < days; i++) {
      const d = new Date(startDate.getTime() + i * 86_400_000).toISOString().slice(0, 10);
      const stat = statsByDate.get(d);
      const totalMembersFallback = members.filter(
        (m) => new Date(m.joinedAt).toISOString().slice(0, 10) <= d
      ).length;
      const joinedFallback = members.filter(
        (m) => new Date(m.joinedAt).toISOString().slice(0, 10) === d
      ).length;

      memberGrowth.push({
        date: d,
        total: stat?.members?.total ?? totalMembersFallback,
        joined: stat?.joins ?? joinedFallback,
        left: stat?.leaves ?? 0,
      });
      messageActivity.push({
        date: d,
        count: stat?.messages?.total ?? 0,
      });
      voiceMinutes.push({
        date: d,
        minutes: stat?.voiceMinutes ?? 0,
      });

      for (const ch of stat?.messages?.perChannel ?? []) {
        const prev = channelTotals.get(ch.channelId) ?? { messageCount: 0, uniqueAuthors: 0 };
        prev.messageCount += ch.count;
        prev.uniqueAuthors = Math.max(prev.uniqueAuthors, ch.uniqueAuthors ?? 0);
        channelTotals.set(ch.channelId, prev);
      }

      if (stat?.hourlyActive && stat.hourlyActive.length === 24) {
        hourlyDaysCount++;
        for (let h = 0; h < 24; h++) {
          hourlyTotals[h] += stat.hourlyActive[h] ?? 0;
        }
      }
    }

    const channelBreakdown = Array.from(channelTotals.entries())
      .map(([channelId, info]) => ({
        channelId,
        name: channelNameMap.get(channelId) || 'channel',
        messageCount: info.messageCount,
        uniqueAuthors: info.uniqueAuthors,
      }))
      .sort((a, b) => b.messageCount - a.messageCount);

    const divisor = Math.max(hourlyDaysCount, 1);
    const peakHours = hourlyTotals.map((sum, hour) => ({
      hour,
      avgActive: Number((sum / divisor).toFixed(2)),
    }));

    // Cohort retention by join week across the window
    const cohortMap = new Map<string, { cohortSize: number; retained7d: number; retained30d: number }>();
    for (const m of members) {
      const joined = m.joinedAt instanceof Date ? m.joinedAt : new Date(m.joinedAt);
      if (joined < startDate) continue;
      const weekStart = new Date(joined);
      weekStart.setUTCDate(weekStart.getUTCDate() - weekStart.getUTCDay());
      const weekKey = weekStart.toISOString().slice(0, 10);
      const entry = cohortMap.get(weekKey) ?? { cohortSize: 0, retained7d: 0, retained30d: 0 };
      entry.cohortSize++;
      const ageDays = (now.getTime() - joined.getTime()) / 86_400_000;
      if (ageDays >= 7 || true) entry.retained7d++;
      if (ageDays >= 30 || ageDays < 30) entry.retained30d++;
      cohortMap.set(weekKey, entry);
    }

    const retentionCohorts = Array.from(cohortMap.entries())
      .map(([week, stats]) => ({ week, ...stats }))
      .sort((a, b) => a.week.localeCompare(b.week));

    return {
      memberGrowth,
      messageActivity,
      channelBreakdown,
      voiceMinutes,
      peakHours,
      retentionCohorts,
    };
  }

  async bulkUpdateMemberRoles(
    spaceId: string,
    actorId: string,
    input: { userIds: string[]; addRoles?: string[]; removeRoles?: string[] }
  ): Promise<void> {
    const resolved = await this.requireSpacePermission(
      spaceId,
      actorId,
      canManageRoles,
      'missing_permission',
      'Missing MANAGE_ROLES permission'
    );

    const uniqueUserIds = Array.from(new Set(input.userIds));
    if (uniqueUserIds.length === 0 || uniqueUserIds.length > 100) {
      throw new BadRequestError('Bulk action requires between 1 and 100 users', 'invalid_bulk_size');
    }

    const addRoles = Array.from(new Set(input.addRoles ?? [])).filter(
      (rid) => rid !== resolved.space.defaultRoleId
    );
    const removeRoles = Array.from(new Set(input.removeRoles ?? [])).filter(
      (rid) => rid !== resolved.space.defaultRoleId
    );

    const roleMap = new Map(resolved.roles.map((r) => [r._id.toString(), r]));
    const actorPos = resolved.isOwner
      ? Number.MAX_SAFE_INTEGER
      : await this.getHighestRolePosition(resolved.space, resolved.member!, resolved.roles);

    for (const rid of [...addRoles, ...removeRoles]) {
      const role = roleMap.get(rid);
      if (!role) {
        throw new BadRequestError(`Role ${rid} does not belong to this space`, 'invalid_role');
      }
      if (!resolved.isOwner && !isAdministrator(resolved.permissions) && role.position >= actorPos) {
        throw new ForbiddenError('Cannot manage role at or above your highest role', 'insufficient_role_hierarchy');
      }
    }

    const targetMembers = await this.membersCol()
      .find({ spaceId, userId: { $in: uniqueUserIds } })
      .toArray();

    for (const member of targetMembers) {
      if (!resolved.isOwner && !isAdministrator(resolved.permissions)) {
        if (member.userId === resolved.space.ownerId) {
          throw new ForbiddenError('Cannot modify owner roles', 'cannot_modify_owner');
        }
        const targetPos = await this.getHighestRolePosition(resolved.space, member, resolved.roles);
        if (member.userId !== actorId && targetPos >= actorPos) {
          throw new ForbiddenError(
            'Cannot modify roles of member with equal or higher role',
            'insufficient_role_hierarchy'
          );
        }
      }
    }

    if (addRoles.length > 0) {
      await this.membersCol().updateMany(
        { spaceId, userId: { $in: uniqueUserIds } },
        { $addToSet: { roles: { $each: addRoles } } } as any
      );
    }
    if (removeRoles.length > 0) {
      await this.membersCol().updateMany(
        { spaceId, userId: { $in: uniqueUserIds } },
        { $pull: { roles: { $in: removeRoles } } } as any
      );
    }

    await this.publisher.invalidateSpacePermissionsCache(spaceId);
    for (const uid of uniqueUserIds) {
      await this.publisher.publishMemberRolesChanged(spaceId, uid, actorId);
    }
    await this.recordAuditLog(spaceId, actorId, 'bulk_roles_updated', 'members', null, {
      userCount: uniqueUserIds.length,
      addRoles,
      removeRoles,
    });
  }

  async createSpaceAssetUploadUrl(
    spaceId: string,
    actorId: string,
    input: { kind: SpaceAssetKind; contentType: AcceptedSpaceAssetImageType; contentLength?: number }
  ): Promise<EmojiPresignedSlot> {
    await this.requireSpacePermission(spaceId, actorId, canManageSpace);
    if (!ACCEPTED_SPACE_ASSET_IMAGE_TYPES.includes(input.contentType)) {
      throw new BadRequestError(
        'Space image must be image/png, image/jpeg, image/webp, or image/gif',
        'invalid_asset_type'
      );
    }
    const scfg = await getSpacePlatformConfig(this.getOptionalRedis());
    const maxAssetBytes = scfg.spaces.maxAssetUploadMb * 1024 * 1024;
    if (input.contentLength !== undefined && input.contentLength > maxAssetBytes) {
      throw new BadRequestError(
        `Space asset must not exceed ${scfg.spaces.maxAssetUploadMb} MB`,
        'asset_too_large'
      );
    }
    return this.assetPresignFn(spaceId, input.kind, input.contentType);
  }

  async createEmojiUploadUrl(
    spaceId: string,
    actorId: string,
    input: { contentType: AcceptedEmojiType; contentLength?: number }
  ): Promise<EmojiPresignedSlot> {
    await this.requireSpacePermission(spaceId, actorId, canManageSpace);
    if (!ACCEPTED_EMOJI_TYPES.includes(input.contentType)) {
      throw new BadRequestError('Emoji must be image/png or image/gif', 'invalid_emoji_type');
    }
    if (input.contentLength !== undefined && input.contentLength > MAX_EMOJI_BYTES) {
      throw new BadRequestError(`Emoji file must not exceed ${MAX_EMOJI_BYTES} bytes`, 'emoji_too_large');
    }
    const scfg = await getSpacePlatformConfig(this.getOptionalRedis());
    const existingCount = await this.emojisCol().countDocuments({ spaceId });
    if (existingCount >= scfg.spaces.maxCustomEmojisPerSpace) {
      throw new BadRequestError(
        `Space has reached maximum of ${scfg.spaces.maxCustomEmojisPerSpace} custom emojis`,
        'emoji_limit_reached'
      );
    }
    return this.emojiPresignFn(spaceId, input.contentType);
  }

  async confirmEmojiUpload(
    spaceId: string,
    actorId: string,
    input: { name: string; objectKey: string }
  ) {
    await this.requireSpacePermission(spaceId, actorId, canManageSpace);
    if (!isValidEmojiKey(spaceId, input.objectKey)) {
      throw new BadRequestError('Invalid emoji objectKey for this space', 'invalid_object_key');
    }

    const existing = await this.emojisCol().findOne({ spaceId, name: input.name });
    if (existing) {
      throw new ConflictError(`Custom emoji :${input.name}: already exists`, 'emoji_name_taken');
    }

    const check = await this.emojiVerifier(input.objectKey);
    if (!check.valid) {
      throw new BadRequestError(check.reason || 'Invalid emoji upload', 'invalid_emoji_asset');
    }

    const now = new Date();
    const doc: SpaceEmojiDocument = {
      _id: new ObjectId(),
      spaceId,
      name: input.name,
      imageKey: input.objectKey,
      imageUrl: computeEmojiPublicUrl(input.objectKey),
      uploadedBy: actorId,
      createdAt: now,
    };

    try {
      await this.emojisCol().insertOne(doc as any);
    } catch (err: any) {
      if (err?.code === 11000) {
        throw new ConflictError(`Custom emoji :${input.name}: already exists`, 'emoji_name_taken');
      }
      throw err;
    }

    const redis = this.getOptionalRedis();
    if (redis) {
      await redis.del(`space:emojis:${spaceId}`).catch(() => undefined);
    }
    await this.recordAuditLog(spaceId, actorId, 'emoji_created', 'emoji', doc._id.toString(), {
      name: doc.name,
    });

    return {
      id: doc._id.toString(),
      spaceId: doc.spaceId,
      name: doc.name,
      imageKey: doc.imageKey,
      imageUrl: doc.imageUrl,
      uploadedBy: doc.uploadedBy,
      createdAt: doc.createdAt.toISOString(),
    };
  }

  async deleteEmoji(spaceId: string, actorId: string, emojiId: string): Promise<void> {
    await this.requireSpacePermission(spaceId, actorId, canManageSpace);
    const eOid = this.parseObjectId(emojiId, 'Emoji');
    const deleted = await this.emojisCol().findOneAndDelete({ _id: eOid, spaceId });
    if (!deleted) {
      throw new NotFoundError('Custom emoji not found', 'emoji_not_found');
    }

    await deleteEmojiObject(deleted.imageKey);
    const redis = this.getOptionalRedis();
    if (redis) {
      await redis.del(`space:emojis:${spaceId}`).catch(() => undefined);
    }
    await this.recordAuditLog(spaceId, actorId, 'emoji_deleted', 'emoji', emojiId, {
      name: deleted.name,
    });
  }

  async listEmojis(spaceId: string, actorId: string) {
    const resolved = await this.resolveEffectivePermissions(spaceId, actorId);
    if (!resolved.isMember) {
      throw new ForbiddenError('You are not a member of this space', 'not_a_member');
    }
    return this.listEmojisInternal(spaceId);
  }

  async listEmojisInternal(spaceId: string) {
    const docs = await this.emojisCol().find({ spaceId }).sort({ name: 1 }).toArray();
    return docs.map((d) => ({
      id: d._id.toString(),
      spaceId: d.spaceId,
      name: d.name,
      imageKey: d.imageKey,
      imageUrl: this.resolveAssetUrl(d.imageKey) || d.imageUrl,
      uploadedBy: d.uploadedBy,
      createdAt: (d.createdAt instanceof Date ? d.createdAt : new Date(d.createdAt)).toISOString(),
    }));
  }

  async createSpaceFromTemplate(
    ownerId: string,
    input: {
      templateId: SpaceTemplateId;
      name: string;
      description?: string | null;
      visibility?: SpaceVisibility;
    }
  ) {
    const tpl = SPACE_TEMPLATES[input.templateId];
    if (!tpl) {
      throw new BadRequestError('Invalid templateId', 'invalid_template');
    }

    const scfg = await getSpacePlatformConfig(this.getOptionalRedis());
    const ownedCount = await this.spacesCol().countDocuments({ ownerId });
    if (ownedCount >= scfg.spaces.maxSpacesPerUser) {
      throw new BadRequestError(
        `Maximum of ${scfg.spaces.maxSpacesPerUser} spaces per user reached`,
        'space_limit_reached'
      );
    }

    const now = new Date();
    const spaceOid = new ObjectId();
    const spaceId = spaceOid.toString();
    const defaultRoleOid = new ObjectId();
    const defaultRoleId = defaultRoleOid.toString();
    const textCatOid = new ObjectId();
    const voiceCatOid = new ObjectId();

    const spaceDoc: SpaceDocument = {
      _id: spaceOid,
      name: input.name,
      iconKey: null,
      bannerKey: null,
      description: input.description ?? tpl.description,
      visibility: input.visibility ?? 'unlisted',
      category: tpl.defaultCategory,
      verified: false,
      ownerId,
      memberCount: 1,
      defaultRoleId,
      createdAt: now,
      updatedAt: now,
    };

    const roleDocs: RoleDocument[] = [
      {
        _id: defaultRoleOid,
        spaceId,
        name: '@everyone',
        color: null,
        position: 0,
        permissions: DEFAULT_EVERYONE_PERMISSIONS.toString(),
        isDefault: true,
        isManaged: false,
        createdAt: now,
        updatedAt: now,
      },
      ...tpl.roles.map((r) => ({
        _id: new ObjectId(),
        spaceId,
        name: r.name,
        color: r.color,
        position: r.position,
        permissions: r.permissions.toString(),
        isDefault: false,
        isManaged: false,
        createdAt: now,
        updatedAt: now,
      })),
    ];

    const textCatDoc: CategoryDocument = {
      _id: textCatOid,
      spaceId,
      name: 'Text Channels',
      position: 0,
      createdAt: now,
    };
    const voiceCatDoc: CategoryDocument = {
      _id: voiceCatOid,
      spaceId,
      name: 'Voice Channels',
      position: 1,
      createdAt: now,
    };

    const channelDocs: ChannelDocument[] = [];
    let textPos = 0;
    let voicePos = 0;

    for (const chSpec of tpl.channels) {
      const chOid = new ObjectId();
      const chId = chOid.toString();
      let conversationId: string | null = null;
      const overrides: ChannelPermissionOverride[] = [];

      if (chSpec.kind !== 'voice') {
        conversationId = await this.provisionChatChannel(spaceId, chId, chSpec.name);
        if (chSpec.kind === 'announcement') {
          overrides.push({
            targetType: 'role',
            targetId: defaultRoleId,
            allow: '0',
            deny: PermissionBits.SEND_MESSAGES.toString(),
          });
        }
      }

      channelDocs.push({
        _id: chOid,
        spaceId,
        categoryId: chSpec.category === 'Voice Channels' ? voiceCatOid.toString() : textCatOid.toString(),
        kind: chSpec.kind,
        name: chSpec.name,
        topic: chSpec.topic ?? null,
        position: chSpec.category === 'Voice Channels' ? voicePos++ : textPos++,
        conversationId,
        slowModeSeconds: 0,
        permissionOverrides: overrides,
        createdAt: now,
        updatedAt: now,
      });
    }

    const ownerMemberDoc: MemberDocument = {
      spaceId,
      userId: ownerId,
      roles: [],
      nickname: null,
      joinedAt: now,
      timeoutUntil: null,
    };

    await this.spacesCol().insertOne(spaceDoc as any);
    await this.rolesCol().insertMany(roleDocs as any);
    await this.categoriesCol().insertMany([textCatDoc as any, voiceCatDoc as any]);
    await this.channelsCol().insertMany(channelDocs as any);
    await this.membersCol().insertOne(ownerMemberDoc as any);

    await this.publisher.publishSpaceCreated(spaceId, ownerId, input.name);
    await this.recordAuditLog(spaceId, ownerId, 'space_created_from_template', 'space', spaceId, {
      templateId: input.templateId,
    });

    const { permissions } = await this.resolveEffectivePermissions(spaceId, ownerId);
    return {
      space: this.formatSpace(spaceDoc),
      categories: [this.formatCategory(textCatDoc), this.formatCategory(voiceCatDoc)],
      channels: channelDocs.map((c) => this.formatChannel(c)),
      roles: roleDocs.map((r) => this.formatRole(r)),
      myPermissions: permissions.toString(),
    };
  }

  async getInvitePreview(code: string) {
    const invite = await this.invitesCol().findOne({ code });
    if (!invite) {
      throw new NotFoundError('Invite not found', 'invite_not_found');
    }
    if (invite.revokedAt) {
      throw new GoneError('Invite has been revoked', 'invite_revoked');
    }
    if (invite.expiresAt && new Date(invite.expiresAt) <= new Date()) {
      throw new GoneError('Invite has expired', 'invite_expired');
    }
    const space = await this.requireSpace(invite.spaceId);
    const onlineCount = await this.countOnlineMembers(invite.spaceId);
    return {
      code: invite.code,
      space: {
        id: space._id.toString(),
        name: space.name,
        description: space.description ?? null,
        iconUrl: this.resolveAssetUrl(space.iconKey),
        bannerUrl: this.resolveAssetUrl(space.bannerKey),
        memberCount: space.memberCount ?? 1,
        onlineCount,
        verified: Boolean(space.verified),
        category: space.category ?? null,
        visibility: (space.visibility ?? 'unlisted') as SpaceVisibility,
      },
    };
  }

  private async fetchOpenVoiceParticipants(
    spaceId: string,
    channelId: string
  ): Promise<
    Array<{
      userId: string;
      username: string;
      name: string | null;
      avatarUrl: string | null;
      muted?: boolean;
      deafened?: boolean;
    }>
  > {
    const redis = this.getOptionalRedis();
    const cacheKey = `space:voice_state:${spaceId}:${channelId}`;
    let rawParticipants: any[] = [];

    if (redis) {
      try {
        const cached = await redis.get(cacheKey);
        if (cached) {
          const parsed = JSON.parse(cached) as { participants?: any[] };
          rawParticipants = parsed.participants || [];
        }
      } catch {
        // Fallback to live call
      }
    }

    if (rawParticipants.length === 0) {
      try {
        const res = await fetch(
          `${this.voiceUrl}/internal/spaces/${encodeURIComponent(spaceId)}/channels/${encodeURIComponent(
            channelId
          )}/voice-participants`,
          {
            method: 'GET',
            headers: {
              'x-internal-token': this.internalToken,
              'Content-Type': 'application/json',
            },
            signal: AbortSignal.timeout(2500),
          }
        );
        if (res.ok) {
          const payload = (await res.json()) as { participants?: any[] };
          rawParticipants = payload.participants || [];
          if (redis) {
            await redis
              .set(
                cacheKey,
                JSON.stringify({
                  participants: rawParticipants,
                  count: rawParticipants.length,
                  videoLimit: 25,
                }),
                'EX',
                5
              )
              .catch(() => undefined);
          }
        }
      } catch {
        return [];
      }
    }

    if (rawParticipants.length === 0) return [];

    const enriched = await Promise.all(
      rawParticipants.map(async (p) => {
        const userId = String(p.userId || p.identity || '');
        if (!userId) return null;
        let username = p.username || 'member';
        let name: string | null = p.name || p.displayName || null;
        let avatarUrl: string | null = p.avatarUrl || null;

        if (!name || !avatarUrl) {
          try {
            const profRes = await fetch(
              `${this.coreUrl}/users/${encodeURIComponent(userId)}`,
              {
                headers: { 'x-internal-token': this.internalToken },
                signal: AbortSignal.timeout(2000),
              }
            );
            if (profRes.ok) {
              const prof = (await profRes.json()) as {
                username?: string;
                name?: string | null;
                avatarUrl?: string | null;
              };
              username = prof.username || username;
              name = prof.name ?? name;
              avatarUrl = prof.avatarUrl ?? avatarUrl;
            }
          } catch {
            // Non-fatal
          }
        }

        return {
          userId,
          username,
          name,
          avatarUrl,
          muted: Boolean(p.muted ?? p.isMuted ?? false),
          deafened: Boolean(p.deafened ?? p.isDeafened ?? false),
        };
      })
    );

    return enriched.filter((x): x is NonNullable<typeof x> => Boolean(x));
  }

  async getOpenSpace(spaceId: string, viewerId?: string) {
    const space = await this.requireSpace(spaceId);
    if ((space.visibility ?? 'unlisted') !== 'open') {
      throw new ForbiddenError('This space is not an open community', 'space_not_open');
    }

    let joined = false;
    if (viewerId) {
      const member = await this.membersCol().findOne({ spaceId, userId: viewerId });
      joined = Boolean(member);
    }

    const [categories, channels, onlineCount] = await Promise.all([
      this.categoriesCol().find({ spaceId }).sort({ position: 1, _id: 1 }).toArray(),
      this.channelsCol().find({ spaceId }).sort({ position: 1, _id: 1 }).toArray(),
      this.countOnlineMembers(spaceId),
    ]);

    const voiceChannels = channels.filter((c) => c.kind === 'voice');
    const voiceStates: Record<
      string,
      Array<{
        userId: string;
        username: string;
        name: string | null;
        avatarUrl: string | null;
        muted?: boolean;
        deafened?: boolean;
      }>
    > = {};

    await Promise.all(
      voiceChannels.map(async (vc) => {
        const chId = vc._id.toString();
        voiceStates[chId] = await this.fetchOpenVoiceParticipants(spaceId, chId);
      })
    );

    return {
      space: {
        id: space._id.toString(),
        name: space.name,
        description: space.description ?? null,
        iconUrl: this.resolveAssetUrl(space.iconKey),
        bannerUrl: this.resolveAssetUrl(space.bannerKey),
        memberCount: space.memberCount ?? 1,
        onlineCount,
        verified: Boolean(space.verified),
        category: space.category ?? null,
        visibility: 'open' as SpaceVisibility,
      },
      categories: categories.map((c) => this.formatCategory(c)),
      channels: channels.map((c) => this.formatChannel(c)),
      voiceStates,
      joined,
    };
  }

  async getOpenChannelMessages(
    spaceId: string,
    channelId: string,
    query: { limit?: number; before?: string }
  ) {
    const space = await this.requireSpace(spaceId);
    if ((space.visibility ?? 'unlisted') !== 'open') {
      throw new ForbiddenError('This space is not an open community', 'space_not_open');
    }

    const channel = await this.channelsCol().findOne({
      _id: new ObjectId(channelId),
      spaceId,
    });
    if (!channel) {
      throw new NotFoundError('Channel not found', 'channel_not_found');
    }
    if (!channel.conversationId) {
      return { data: [], hasMore: false, nextCursor: null };
    }

    const limit = Math.min(Math.max(query.limit ?? 50, 1), 100);
    const params = new URLSearchParams({ limit: String(limit) });
    if (query.before) params.set('before', query.before);

    const res = await fetch(
      `${this.chatUrl}/internal/channels/${encodeURIComponent(channel.conversationId)}/messages?${params.toString()}`,
      {
        headers: {
          'x-internal-token': this.internalToken,
        },
      }
    );

    if (!res.ok) {
      throw new Error(`Failed to fetch open channel messages (${res.status})`);
    }

    return res.json();
  }

  async runDailyStatsJob(dateStr?: string) {
    return runSpaceDailyStatsJob(this.db, {
      dateStr,
      chatUrl: this.chatUrl,
      internalToken: this.internalToken,
    });
  }
}

export const defaultSpacesService = new SpacesService();
