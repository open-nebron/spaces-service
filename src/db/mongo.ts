import { MongoClient, type Collection, type Db } from 'mongodb';
import { env } from '../config/env.js';

export interface WelcomeScreenConfig {
  enabled: boolean;
  title: string;
  description: string;
  channels: string[];
  questions: string[];
}

export type SpaceVisibility = 'public' | 'unlisted' | 'private' | 'open';

export interface SpaceDocument {
  _id?: any;
  name: string;
  iconKey: string | null;
  bannerKey: string | null;
  description: string | null;
  visibility?: SpaceVisibility;
  category?: string | null;
  verified?: boolean;
  ownerId: string;
  memberCount: number;
  defaultRoleId: string;
  welcomeScreen?: WelcomeScreenConfig | null;
  afkChannelId?: string | null;
  afkTimeoutSeconds?: number;
  encryptionEnabled?: boolean;
  installedBots?: Array<{
    botId: string;
    name: string;
    avatarUrl: string | null;
    permissions: string;
    addedBy: string;
    addedAt: string;
  }>;
  createdAt: Date;
  updatedAt: Date;
}

export interface CategoryDocument {
  _id?: any;
  spaceId: string;
  name: string;
  position: number;
  createdAt: Date;
}

export interface ChannelPermissionOverride {
  targetType: 'role' | 'member';
  targetId: string;
  allow: string;
  deny: string;
}

export interface ChannelDocument {
  _id?: any;
  spaceId: string;
  categoryId: string | null;
  kind: 'text' | 'voice' | 'announcement' | 'forum';
  name: string;
  topic: string | null;
  position: number;
  conversationId: string | null;
  slowModeSeconds?: number;
  icon?: string | null;
  iconColor?: string | null;
  permissionOverrides: ChannelPermissionOverride[];
  createdAt: Date;
  updatedAt: Date;
}

export interface RoleDocument {
  _id?: any;
  spaceId: string;
  name: string;
  color: string | null;
  position: number;
  permissions: string;
  isDefault: boolean;
  isManaged: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface MemberDocument {
  _id?: any;
  spaceId: string;
  userId: string;
  roles: string[];
  nickname: string | null;
  isBot?: boolean;
  joinedAt: Date;
  timeoutUntil: Date | null;
}

export interface BanDocument {
  _id?: any;
  spaceId: string;
  userId: string;
  bannedBy: string;
  reason: string | null;
  createdAt: Date;
}

export interface InviteUsedByEntry {
  userId: string;
  joinedAt: Date;
}

export interface InviteDocument {
  _id?: any;
  spaceId: string;
  code: string;
  createdBy: string;
  maxUses: number | null;
  uses: number;
  usedBy?: InviteUsedByEntry[];
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

export interface SpaceMuteDocument {
  _id?: any;
  userId: string;
  targetType: 'space' | 'channel';
  targetId: string;
  mutedUntil: Date | null;
  createdAt: Date;
}

export interface VoicePreferencesDocument {
  _id?: any;
  userId: string;
  pushToTalk: boolean;
  pttKey: string;
  afkAutoMove: boolean;
  updatedAt: Date;
}

export type JoinRequestStatus = 'pending' | 'accepted' | 'rejected';

export interface SpaceJoinRequestDocument {
  _id?: any;
  spaceId: string;
  userId: string;
  status: JoinRequestStatus;
  createdAt: Date;
  reviewedAt: Date | null;
  reviewedBy: string | null;
  rejectionReason: string | null;
}

export interface SpaceAuditLogDocument {
  _id?: any;
  spaceId: string;
  actorId: string;
  action: string;
  target: string;
  targetId: string | null;
  metadata?: Record<string, unknown>;
  createdAt: Date;
}

export interface SpaceDailyStatsDocument {
  _id?: any;
  spaceId: string;
  date: string; // YYYY-MM-DD
  members: { total: number; new: number; active: number };
  messages: {
    total: number;
    perChannel: Array<{ channelId: string; count: number; uniqueAuthors?: number }>;
  };
  voiceMinutes: number;
  reactions: number;
  joins: number;
  leaves: number;
  hourlyActive?: number[];
  updatedAt: Date;
}

export interface SpaceEmojiDocument {
  _id?: any;
  spaceId: string;
  name: string;
  imageKey: string;
  imageUrl: string;
  uploadedBy: string;
  createdAt: Date;
}

let client: MongoClient | null = null;
let db: Db | null = null;

export async function connectMongo(url: string = env.MONGO_URL): Promise<{ client: MongoClient; db: Db }> {
  if (client && db) {
    return { client, db };
  }

  client = new MongoClient(url, {
    maxPoolSize: 20,
    minPoolSize: 2,
    serverSelectionTimeoutMS: 5000,
  });

  await client.connect();
  db = client.db();

  await initMongoIndexes(db);

  return { client, db };
}

export async function initMongoIndexes(database: Db): Promise<void> {
  const spaces = database.collection<SpaceDocument>('spaces');
  await spaces.createIndex({ ownerId: 1 }, { name: 'idx_spaces_ownerId' });
  await spaces.createIndex(
    { visibility: 1, memberCount: -1 },
    { name: 'idx_spaces_visibility_members' }
  );
  await spaces.createIndex(
    { name: 'text', description: 'text' },
    { name: 'idx_spaces_text_search' }
  );

  await database.collection<CategoryDocument>('categories').createIndex(
    { spaceId: 1, position: 1 },
    { name: 'idx_categories_space_pos' }
  );

  const channels = database.collection<ChannelDocument>('channels');
  await channels.createIndex({ spaceId: 1, position: 1 }, { name: 'idx_channels_space_pos' });
  await channels.createIndex({ conversationId: 1 }, { sparse: true, name: 'idx_channels_conversationId' });

  await database.collection<RoleDocument>('roles').createIndex(
    { spaceId: 1, position: 1 },
    { name: 'idx_roles_space_pos' }
  );

  const members = database.collection<MemberDocument>('members');
  await members.createIndex({ spaceId: 1, userId: 1 }, { unique: true, name: 'idx_members_space_user_unique' });
  await members.createIndex({ userId: 1 }, { name: 'idx_members_userId' });

  await database.collection<BanDocument>('bans').createIndex(
    { spaceId: 1, userId: 1 },
    { unique: true, name: 'idx_bans_space_user_unique' }
  );

  const invites = database.collection<InviteDocument>('invites');
  await invites.createIndex({ code: 1 }, { unique: true, name: 'idx_invites_code_unique' });
  await invites.createIndex({ spaceId: 1, createdAt: -1 }, { name: 'idx_invites_spaceId' });

  const spaceMutes = database.collection<SpaceMuteDocument>('space_mutes');
  await spaceMutes.createIndex(
    { userId: 1, targetType: 1, targetId: 1 },
    { unique: true, name: 'idx_space_mutes_user_target_unique' }
  );
  await spaceMutes.createIndex({ userId: 1 }, { name: 'idx_space_mutes_userId' });

  await database
    .collection<VoicePreferencesDocument>('voice_preferences')
    .createIndex({ userId: 1 }, { unique: true, name: 'idx_voice_prefs_userId_unique' });

  const joinRequests = database.collection<SpaceJoinRequestDocument>('space_join_requests');
  await joinRequests.createIndex(
    { spaceId: 1, status: 1, createdAt: -1 },
    { name: 'idx_join_requests_space_status_created' }
  );
  await joinRequests.createIndex(
    { userId: 1, spaceId: 1, status: 1 },
    {
      unique: true,
      partialFilterExpression: { status: 'pending' },
      name: 'idx_join_requests_pending_unique',
    }
  );

  const auditLogs = database.collection<SpaceAuditLogDocument>('space_audit_log');
  await auditLogs.createIndex(
    { createdAt: 1 },
    { expireAfterSeconds: 90 * 86400, name: 'idx_audit_log_ttl_90d' }
  );
  await auditLogs.createIndex(
    { spaceId: 1, createdAt: -1 },
    { name: 'idx_audit_log_space_created' }
  );
  await auditLogs.createIndex(
    { spaceId: 1, actorId: 1, createdAt: -1 },
    { name: 'idx_audit_log_space_actor_created' }
  );
  await auditLogs.createIndex(
    { spaceId: 1, action: 1, createdAt: -1 },
    { name: 'idx_audit_log_space_action_created' }
  );

  await database
    .collection<SpaceDailyStatsDocument>('space_daily_stats')
    .createIndex({ spaceId: 1, date: 1 }, { unique: true, name: 'idx_daily_stats_space_date' });

  await database
    .collection<SpaceEmojiDocument>('space_emojis')
    .createIndex({ spaceId: 1, name: 1 }, { unique: true, name: 'idx_space_emojis_space_name' });
}

export function getDb(): Db {
  if (!db) {
    throw new Error('MongoDB not initialized. Call connectMongo() first.');
  }
  return db;
}

export function getMongoClient(): MongoClient {
  if (!client) {
    throw new Error('MongoClient not initialized.');
  }
  return client;
}

export async function closeMongo(): Promise<void> {
  if (client) {
    await client.close();
    client = null;
    db = null;
  }
}

export async function isMongoHealthy(dbInstance?: Db): Promise<boolean> {
  try {
    const target = dbInstance ?? db;
    if (!target) return false;
    await target.command({ ping: 1 });
    return true;
  } catch {
    return false;
  }
}

export function getSpacesCollection(dbInstance?: Db): Collection<SpaceDocument> {
  return (dbInstance ?? getDb()).collection<SpaceDocument>('spaces');
}

export function getCategoriesCollection(dbInstance?: Db): Collection<CategoryDocument> {
  return (dbInstance ?? getDb()).collection<CategoryDocument>('categories');
}

export function getChannelsCollection(dbInstance?: Db): Collection<ChannelDocument> {
  return (dbInstance ?? getDb()).collection<ChannelDocument>('channels');
}

export function getRolesCollection(dbInstance?: Db): Collection<RoleDocument> {
  return (dbInstance ?? getDb()).collection<RoleDocument>('roles');
}

export function getMembersCollection(dbInstance?: Db): Collection<MemberDocument> {
  return (dbInstance ?? getDb()).collection<MemberDocument>('members');
}

export function getBansCollection(dbInstance?: Db): Collection<BanDocument> {
  return (dbInstance ?? getDb()).collection<BanDocument>('bans');
}

export function getInvitesCollection(dbInstance?: Db): Collection<InviteDocument> {
  return (dbInstance ?? getDb()).collection<InviteDocument>('invites');
}

export function getSpaceMutesCollection(dbInstance?: Db): Collection<SpaceMuteDocument> {
  return (dbInstance ?? getDb()).collection<SpaceMuteDocument>('space_mutes');
}

export function getVoicePreferencesCollection(
  dbInstance?: Db
): Collection<VoicePreferencesDocument> {
  return (dbInstance ?? getDb()).collection<VoicePreferencesDocument>('voice_preferences');
}

export function getJoinRequestsCollection(
  dbInstance?: Db
): Collection<SpaceJoinRequestDocument> {
  return (dbInstance ?? getDb()).collection<SpaceJoinRequestDocument>('space_join_requests');
}

export function getAuditLogCollection(dbInstance?: Db): Collection<SpaceAuditLogDocument> {
  return (dbInstance ?? getDb()).collection<SpaceAuditLogDocument>('space_audit_log');
}

export function getDailyStatsCollection(dbInstance?: Db): Collection<SpaceDailyStatsDocument> {
  return (dbInstance ?? getDb()).collection<SpaceDailyStatsDocument>('space_daily_stats');
}

export function getSpaceEmojisCollection(dbInstance?: Db): Collection<SpaceEmojiDocument> {
  return (dbInstance ?? getDb()).collection<SpaceEmojiDocument>('space_emojis');
}
