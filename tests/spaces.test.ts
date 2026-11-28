import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import {
  ALL_PERMISSIONS,
  DEFAULT_EVERYONE_PERMISSIONS,
  PermissionBits,
  canConnectVoice,
  canManageChannels,
  canManageRoles,
  canSend,
  canView,
  parsePermissions,
} from '@nebron/permissions';
import { buildApp } from '../src/app.js';
import * as mongoDb from '../src/db/mongo.js';
import { getRedisClient, closeRedis } from '../src/db/redis.js';
import { jwksService } from '../src/auth/jwks.js';
import { env } from '../src/config/env.js';
import { SpacesEventPublisher } from '../src/modules/events/publisher.js';
import { SpacesService } from '../src/modules/spaces/spaces.service.js';
import {
  createSpacesToken,
  getTestJwks,
  startMockIntegrationServers,
  type MockIntegrationServers,
} from './helpers.js';

describe('Spaces Service Integration Tests (V3-5)', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let redis: Redis;
  let mocks: MockIntegrationServers;
  let publisher: SpacesEventPublisher;
  let service: SpacesService;
  let eventStreamKey: string;

  // Mix 24-hex ObjectId (real auth-service format) and UUID userIds
  const ownerId = new ObjectId().toHexString();
  const aliceId = new ObjectId().toHexString();
  const bobId = crypto.randomUUID();
  const charlieId = new ObjectId().toHexString();
  const bannedGlobalUserId = new ObjectId().toHexString();

  let tokenOwner: string;
  let tokenAlice: string;
  let tokenBob: string;
  let tokenCharlie: string;
  let tokenGlobalBanned: string;

  beforeAll(async () => {
    await mongoDb.closeMongo();
    const dbName = `test_spaces_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://127.0.0.1:27017/${dbName}`);
    client = conn.client;
    db = conn.db;

    redis = getRedisClient();
    eventStreamKey = `test.spaces.events.${crypto.randomUUID().slice(0, 8)}`;

    const jwks = await getTestJwks();
    jwksService.setLocalJwks(jwks);

    tokenOwner = await createSpacesToken(ownerId);
    tokenAlice = await createSpacesToken(aliceId);
    tokenBob = await createSpacesToken(bobId);
    tokenCharlie = await createSpacesToken(charlieId);
    tokenGlobalBanned = await createSpacesToken(bannedGlobalUserId);

    mocks = await startMockIntegrationServers(env.INTERNAL_TOKEN);
    publisher = new SpacesEventPublisher(redis, eventStreamKey);
    service = new SpacesService(db, publisher, {
      chatUrl: mocks.chatUrl,
      voiceUrl: mocks.voiceUrl,
      internalToken: env.INTERNAL_TOKEN,
    });

    app = await buildApp({ spacesService: service });
    await app.ready();
  });

  beforeEach(() => {
    mocks.setChatDown(false);
  });

  afterAll(async () => {
    await redis.del(eventStreamKey, `user:banned:${bannedGlobalUserId}`);
    if (app) await app.close();
    if (mocks) await mocks.close();
    if (db) await db.dropDatabase();
    await mongoDb.closeMongo();
    await closeRedis();
  });

  async function findEvent(type: string, matchFn: (p: any) => boolean) {
    const entries = await redis.xrevrange(eventStreamKey, '+', '-', 'COUNT', 100);
    for (const [, fields] of entries) {
      const map: Record<string, string> = {};
      for (let i = 0; i < fields.length; i += 2) {
        map[fields[i]] = fields[i + 1];
      }
      if (map.type === type && map.payload) {
        const payload = JSON.parse(map.payload);
        if (matchFn(payload)) return payload;
      }
    }
    return null;
  }

  async function createTestSpace(name: string = 'Nebron Builders') {
    const res = await app.inject({
      method: 'POST',
      url: '/spaces',
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { name, description: 'Engineering space' },
    });
    expect(res.statusCode).toBe(201);
    return res.json();
  }

  async function joinUserToSpace(spaceId: string, userToken: string) {
    const invRes = await app.inject({
      method: 'POST',
      url: `/spaces/${spaceId}/invites`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: {},
    });
    expect(invRes.statusCode).toBe(201);
    const code = invRes.json().invite.code as string;

    const joinRes = await app.inject({
      method: 'POST',
      url: `/spaces/join/${code}`,
      headers: { authorization: `Bearer ${userToken}` },
    });
    expect(joinRes.statusCode).toBe(200);
    return joinRes.json();
  }

  it('1. GET /health and GET /metrics respond 200 with health and Prometheus placeholder', async () => {
    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json().status).toBe('ok');

    const metrics = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.headers['content-type']).toContain('text/plain');
    expect(metrics.body).toContain('spaces_http_requests_total');
  });

  it('2. POST /spaces creates space, @everyone role, #general chat channel, General voice channel, and emits event', async () => {
    const beforeCalls = mocks.chatCalls.length;
    const body = await createTestSpace('Alpha Server');

    expect(body.space.name).toBe('Alpha Server');
    expect(body.space.ownerId).toBe(ownerId);
    expect(body.space.memberCount).toBe(1);
    expect(body.roles).toHaveLength(1);
    expect(body.roles[0].isDefault).toBe(true);
    expect(body.roles[0].name).toBe('@everyone');
    expect(body.categories).toHaveLength(2);
    expect(body.channels).toHaveLength(2);

    const generalText = body.channels.find((c: any) => c.kind === 'text');
    const generalVoice = body.channels.find((c: any) => c.kind === 'voice');
    expect(generalText.name).toBe('general');
    expect(generalText.conversationId).toBeTruthy();
    expect(generalVoice.name).toBe('General');
    expect(generalVoice.conversationId).toBeNull();
    expect(mocks.chatCalls.length).toBe(beforeCalls + 1);
    expect(parsePermissions(body.myPermissions)).toBe(ALL_PERMISSIONS);

    const evt = await findEvent('spaces.space.created', (p) => p.spaceId === body.space.id);
    expect(evt).toBeTruthy();
    expect(evt.ownerId).toBe(ownerId);
  });

  it('3. POST /spaces rejects short name (<2 chars) and surfaces 503 if chat-service is down', async () => {
    const badName = await app.inject({
      method: 'POST',
      url: '/spaces',
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { name: 'A' },
    });
    expect(badName.statusCode).toBe(400);

    mocks.setChatDown(true);
    const chatDownRes = await app.inject({
      method: 'POST',
      url: '/spaces',
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { name: 'Valid Server' },
    });
    expect(chatDownRes.statusCode).toBe(503);
  });

  it('4. GET /spaces lists user spaces and GET /spaces/:id blocks non-members (403)', async () => {
    const { space } = await createTestSpace('Members Only');

    const myRes = await app.inject({
      method: 'GET',
      url: '/spaces',
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(myRes.statusCode).toBe(200);
    expect(myRes.json().spaces.some((s: any) => s.id === space.id)).toBe(true);

    const outsiderRes = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}`,
      headers: { authorization: `Bearer ${tokenAlice}` },
    });
    expect(outsiderRes.statusCode).toBe(403);
    expect(outsiderRes.json().error.code).toBe('not_a_member');
  });

  it('5. PATCH /spaces/:id enforces MANAGE_SPACE and publishes spaces.space.updated', async () => {
    const { space } = await createTestSpace('Editable');
    await joinUserToSpace(space.id, tokenAlice);

    const denied = await app.inject({
      method: 'PATCH',
      url: `/spaces/${space.id}`,
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: { name: 'Hijacked' },
    });
    expect(denied.statusCode).toBe(403);

    const ok = await app.inject({
      method: 'PATCH',
      url: `/spaces/${space.id}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { name: 'Edited Name', description: 'Updated desc' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().space.name).toBe('Edited Name');

    const evt = await findEvent('spaces.space.updated', (p) => p.spaceId === space.id);
    expect(evt).toBeTruthy();
  });

  it('6. DELETE /spaces/:id allows owner only and cascades delete', async () => {
    const { space } = await createTestSpace('Disposable');
    await joinUserToSpace(space.id, tokenAlice);

    const nonOwner = await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}`,
      headers: { authorization: `Bearer ${tokenAlice}` },
    });
    expect(nonOwner.statusCode).toBe(403);

    const ownerDel = await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(ownerDel.statusCode).toBe(204);

    const afterGet = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(afterGet.statusCode).toBe(404);
    expect(await findEvent('spaces.space.deleted', (p) => p.spaceId === space.id)).toBeTruthy();
  });

  it('7. Invite flow supports maxUses=1, idempotent re-join, and emits spaces.member.added', async () => {
    const { space } = await createTestSpace('Invite Flow');

    const invRes = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/invites`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { maxUses: 1, expiresInHours: 24 },
    });
    expect(invRes.statusCode).toBe(201);
    const code = invRes.json().invite.code;

    const joinAlice = await app.inject({
      method: 'POST',
      url: `/spaces/join/${code}`,
      headers: { authorization: `Bearer ${tokenAlice}` },
    });
    expect(joinAlice.statusCode).toBe(200);
    expect(joinAlice.json().alreadyMember).toBe(false);
    expect(joinAlice.json().space.memberCount).toBe(2);

    // Re-join by Alice is idempotent even when maxUses reached
    const rejoinAlice = await app.inject({
      method: 'POST',
      url: `/spaces/join/${code}`,
      headers: { authorization: `Bearer ${tokenAlice}` },
    });
    expect(rejoinAlice.statusCode).toBe(200);
    expect(rejoinAlice.json().alreadyMember).toBe(true);

    // Second new user fails 410 invite_exhausted
    const joinBob = await app.inject({
      method: 'POST',
      url: `/spaces/join/${code}`,
      headers: { authorization: `Bearer ${tokenBob}` },
    });
    expect(joinBob.statusCode).toBe(410);
    expect(joinBob.json().error.code).toBe('invite_exhausted');

    expect(
      await findEvent('spaces.member.added', (p) => p.spaceId === space.id && p.userId === aliceId)
    ).toBeTruthy();
  });

  it('8. Invite revocation and expiration reject joins with 410', async () => {
    const { space } = await createTestSpace('Invite Edge');
    const invRes = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/invites`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: {},
    });
    const code = invRes.json().invite.code;

    const delRes = await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}/invites/${code}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(delRes.statusCode).toBe(204);

    const joinRevoked = await app.inject({
      method: 'POST',
      url: `/spaces/join/${code}`,
      headers: { authorization: `Bearer ${tokenAlice}` },
    });
    expect(joinRevoked.statusCode).toBe(410);
    expect(joinRevoked.json().error.code).toBe('invite_revoked');

    // Insert expired invite directly
    const expiredCode = 'exp' + crypto.randomUUID().slice(0, 6);
    await db.collection('invites').insertOne({
      spaceId: space.id,
      code: expiredCode,
      createdBy: ownerId,
      maxUses: null,
      uses: 0,
      expiresAt: new Date(Date.now() - 60000),
      revokedAt: null,
      createdAt: new Date(),
    });
    const joinExpired = await app.inject({
      method: 'POST',
      url: `/spaces/join/${expiredCode}`,
      headers: { authorization: `Bearer ${tokenAlice}` },
    });
    expect(joinExpired.statusCode).toBe(410);
    expect(joinExpired.json().error.code).toBe('invite_expired');
  });

  it('9. Roles CRUD & assignment enforces MANAGE_ROLES and forbids deleting @everyone', async () => {
    const { space, roles: initRoles } = await createTestSpace('Role Lab');
    const defaultRoleId = initRoles[0].id;
    await joinUserToSpace(space.id, tokenAlice);

    // Alice lacks MANAGE_ROLES initially
    const denied = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/roles`,
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: { name: 'Rogue', permissions: PermissionBits.ADMINISTRATOR.toString() },
    });
    expect(denied.statusCode).toBe(403);

    // Owner creates Moderator role
    const roleRes = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/roles`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: {
        name: 'Moderator',
        color: '#22C55E',
        permissions: (
          PermissionBits.MANAGE_MESSAGES |
          PermissionBits.KICK_MEMBERS |
          PermissionBits.MANAGE_CHANNELS
        ).toString(),
        position: 5,
      },
    });
    expect(roleRes.statusCode).toBe(201);
    const modRole = roleRes.json().role;
    expect(await findEvent('spaces.role.changed', (p) => p.roleId === modRole.id)).toBeTruthy();

    // Assign role to Alice
    const assignRes = await app.inject({
      method: 'PUT',
      url: `/spaces/${space.id}/members/${aliceId}/roles`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { roleIds: [modRole.id] },
    });
    expect(assignRes.statusCode).toBe(200);
    expect(assignRes.json().member.roles).toEqual([modRole.id]);
    expect(
      await findEvent('spaces.member.roles.changed', (p) => p.userId === aliceId)
    ).toBeTruthy();

    // Verify Alice now has MANAGE_CHANNELS
    const permRes = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/permissions/${aliceId}`,
      headers: { authorization: `Bearer ${tokenAlice}` },
    });
    expect(permRes.statusCode).toBe(200);
    expect(canManageChannels(parsePermissions(permRes.json().permissions))).toBe(true);
    expect(canManageRoles(parsePermissions(permRes.json().permissions))).toBe(false);

    // Cannot delete @everyone role -> 400
    const delDefault = await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}/roles/${defaultRoleId}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(delDefault.statusCode).toBe(400);

    // Patch & delete Moderator role
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/spaces/${space.id}/roles/${modRole.id}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { name: 'Senior Mod' },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().role.name).toBe('Senior Mod');

    const delMod = await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}/roles/${modRole.id}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(delMod.statusCode).toBe(204);
  });

  it('10. Role hierarchy stops non-owner from assigning/modifying roles at or above their own rank or granting ADMINISTRATOR', async () => {
    const { space } = await createTestSpace('Hierarchy Lab');
    await joinUserToSpace(space.id, tokenAlice);
    await joinUserToSpace(space.id, tokenBob);
    await joinUserToSpace(space.id, tokenCharlie);

    const lowRole = (
      await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/roles`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: {
          name: 'RoleManager',
          permissions: (PermissionBits.MANAGE_ROLES | PermissionBits.KICK_MEMBERS).toString(),
          position: 3,
        },
      })
    ).json().role;

    const highRole = (
      await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/roles`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: {
          name: 'Elder',
          permissions: PermissionBits.MANAGE_SPACE.toString(),
          position: 8,
        },
      })
    ).json().role;

    await app.inject({
      method: 'PUT',
      url: `/spaces/${space.id}/members/${aliceId}/roles`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { roleIds: [lowRole.id] },
    });

    await app.inject({
      method: 'PUT',
      url: `/spaces/${space.id}/members/${bobId}/roles`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { roleIds: [highRole.id] },
    });

    // Alice cannot edit HighRole
    const editHigh = await app.inject({
      method: 'PATCH',
      url: `/spaces/${space.id}/roles/${highRole.id}`,
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: { name: 'Hacked' },
    });
    expect(editHigh.statusCode).toBe(403);

    // Alice cannot create ADMINISTRATOR role
    const adminCreate = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/roles`,
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: { name: 'Super', permissions: PermissionBits.ADMINISTRATOR.toString(), position: 1 },
    });
    expect(adminCreate.statusCode).toBe(403);

    // Alice cannot assign HighRole to Charlie
    const assignHigh = await app.inject({
      method: 'PUT',
      url: `/spaces/${space.id}/members/${charlieId}/roles`,
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: { roleIds: [highRole.id] },
    });
    expect(assignHigh.statusCode).toBe(403);

    // Alice cannot kick Bob (who holds HighRole)
    const kickHigher = await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}/members/${bobId}`,
      headers: { authorization: `Bearer ${tokenAlice}` },
    });
    expect(kickHigher.statusCode).toBe(403);
  });

  it('11. Channel CRUD and permissionOverrides control channel visibility and effective perms', async () => {
    const { space, roles } = await createTestSpace('Channels & Overrides');
    const everyoneRoleId = roles[0].id;
    await joinUserToSpace(space.id, tokenAlice);
    await joinUserToSpace(space.id, tokenBob);

    // Create VIP role
    const vipRole = (
      await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/roles`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'VIP', permissions: DEFAULT_EVERYONE_PERMISSIONS.toString(), position: 4 },
      })
    ).json().role;

    await app.inject({
      method: 'PUT',
      url: `/spaces/${space.id}/members/${bobId}/roles`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { roleIds: [vipRole.id] },
    });

    // Create private text channel denying VIEW_CHANNEL to @everyone, allowing VIP + explicit member override for Charlie? Let's test VIP + Alice deny/allow
    const chRes = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/channels`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: {
        name: 'vip-lounge',
        kind: 'text',
        topic: 'Private room',
        permissionOverrides: [
          {
            targetType: 'role',
            targetId: everyoneRoleId,
            allow: '0',
            deny: PermissionBits.VIEW_CHANNEL.toString(),
          },
          {
            targetType: 'role',
            targetId: vipRole.id,
            allow: PermissionBits.VIEW_CHANNEL.toString(),
            deny: '0',
          },
        ],
      },
    });
    expect(chRes.statusCode).toBe(201);
    const vipChannel = chRes.json().channel;
    expect(vipChannel.conversationId).toBeTruthy();

    // Alice (not VIP) cannot see vip-lounge in GET /spaces/:id/channels
    const aliceChannels = (
      await app.inject({
        method: 'GET',
        url: `/spaces/${space.id}/channels`,
        headers: { authorization: `Bearer ${tokenAlice}` },
      })
    ).json().channels;
    expect(aliceChannels.some((c: any) => c.id === vipChannel.id)).toBe(false);

    // Bob (VIP) DOES see vip-lounge
    const bobChannels = (
      await app.inject({
        method: 'GET',
        url: `/spaces/${space.id}/channels`,
        headers: { authorization: `Bearer ${tokenBob}` },
      })
    ).json().channels;
    expect(bobChannels.some((c: any) => c.id === vipChannel.id)).toBe(true);

    // Owner adds member-specific override denying SEND_MESSAGES to Bob on vip-lounge
    const patchCh = await app.inject({
      method: 'PATCH',
      url: `/spaces/${space.id}/channels/${vipChannel.id}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: {
        permissionOverrides: [
          ...vipChannel.permissionOverrides,
          {
            targetType: 'member',
            targetId: bobId,
            allow: '0',
            deny: PermissionBits.SEND_MESSAGES.toString(),
          },
        ],
      },
    });
    expect(patchCh.statusCode).toBe(200);
    expect(
      await findEvent('spaces.channel.permissions.changed', (p) => p.channelId === vipChannel.id)
    ).toBeTruthy();

    // Query effective channel permissions via INTERNAL_TOKEN (as chat-service does)
    const bobChPermsRes = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/channels/${vipChannel.id}/permissions/${bobId}`,
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
    });
    expect(bobChPermsRes.statusCode).toBe(200);
    const bobPerms = parsePermissions(bobChPermsRes.json().permissions);
    expect(canView(bobPerms)).toBe(true);
    expect(canSend(bobPerms)).toBe(false);

    // Owner still has ALL permissions regardless of @everyone deny
    const ownerChPerms = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/channels/${vipChannel.id}/permissions/${ownerId}`,
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
    });
    expect(parsePermissions(ownerChPerms.json().permissions)).toBe(ALL_PERMISSIONS);

    // Delete channel
    const delCh = await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}/channels/${vipChannel.id}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(delCh.statusCode).toBe(204);
  });

  it('12. Categories CRUD creates, renames, and cleans categoryId when deleted', async () => {
    const { space } = await createTestSpace('Cat Test');
    const cat = (
      await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/categories`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'Projects', position: 5 },
      })
    ).json().category;

    const ch = (
      await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/channels`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'v3', kind: 'text', categoryId: cat.id },
      })
    ).json().channel;
    expect(ch.categoryId).toBe(cat.id);

    await app.inject({
      method: 'PATCH',
      url: `/spaces/${space.id}/categories/${cat.id}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { name: 'Core Projects' },
    });

    const delCat = await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}/categories/${cat.id}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(delCat.statusCode).toBe(204);

    const refreshed = (
      await app.inject({
        method: 'GET',
        url: `/spaces/${space.id}/channels`,
        headers: { authorization: `Bearer ${tokenOwner}` },
      })
    ).json().channels;
    const found = refreshed.find((c: any) => c.id === ch.id);
    expect(found.categoryId).toBeNull();
  });

  it('13. Kick and Ban remove member, forbid kicking owner, block banned re-join, and allow after unban', async () => {
    const { space } = await createTestSpace('Moderation Space');
    await joinUserToSpace(space.id, tokenAlice);
    await joinUserToSpace(space.id, tokenBob);

    // Grant Alice KICK_MEMBERS
    const modRole = (
      await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/roles`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'Kicker', permissions: PermissionBits.KICK_MEMBERS.toString(), position: 2 },
      })
    ).json().role;

    await app.inject({
      method: 'PUT',
      url: `/spaces/${space.id}/members/${aliceId}/roles`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { roleIds: [modRole.id] },
    });

    // Alice CANNOT kick owner -> 403 cannot_kick_owner
    const kickOwner = await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}/members/${ownerId}`,
      headers: { authorization: `Bearer ${tokenAlice}` },
    });
    expect(kickOwner.statusCode).toBe(403);
    expect(kickOwner.json().error.code).toBe('cannot_kick_owner');

    // Alice CAN kick Bob
    const kickBob = await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}/members/${bobId}`,
      headers: { authorization: `Bearer ${tokenAlice}` },
    });
    expect(kickBob.statusCode).toBe(204);
    expect(
      await findEvent('spaces.member.removed', (p) => p.spaceId === space.id && p.userId === bobId)
    ).toBeTruthy();

    // Owner bans Charlie -> invite join rejects 403 space_banned
    const invRes = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/invites`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: {},
    });
    const code = invRes.json().invite.code;

    const banRes = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/bans`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { userId: charlieId, reason: 'Spamming' },
    });
    expect(banRes.statusCode).toBe(201);

    const joinBanned = await app.inject({
      method: 'POST',
      url: `/spaces/join/${code}`,
      headers: { authorization: `Bearer ${tokenCharlie}` },
    });
    expect(joinBanned.statusCode).toBe(403);
    expect(joinBanned.json().error.code).toBe('space_banned');

    // Unban Charlie -> now can join cleanly
    const unbanRes = await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}/bans/${charlieId}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(unbanRes.statusCode).toBe(204);

    const joinAfterUnban = await app.inject({
      method: 'POST',
      url: `/spaces/join/${code}`,
      headers: { authorization: `Bearer ${tokenCharlie}` },
    });
    expect(joinAfterUnban.statusCode).toBe(200);
  });

  it('14. Self-leave works for members (decrements memberCount) and rejects owner leaving', async () => {
    const { space } = await createTestSpace('Leave Space');
    await joinUserToSpace(space.id, tokenAlice);

    const ownerLeave = await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}/members/${ownerId}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(ownerLeave.statusCode).toBe(400);

    const aliceLeave = await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}/members/${aliceId}`,
      headers: { authorization: `Bearer ${tokenAlice}` },
    });
    expect(aliceLeave.statusCode).toBe(204);

    const memRes = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/members`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(memRes.json().members).toHaveLength(1);
  });

  it('15. Member pagination returns paginated results cleanly', async () => {
    const { space } = await createTestSpace('Paginate Members');
    await joinUserToSpace(space.id, tokenAlice);
    await joinUserToSpace(space.id, tokenBob);

    const page1 = (
      await app.inject({
        method: 'GET',
        url: `/spaces/${space.id}/members?limit=2`,
        headers: { authorization: `Bearer ${tokenOwner}` },
      })
    ).json();
    expect(page1.members).toHaveLength(2);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = (
      await app.inject({
        method: 'GET',
        url: `/spaces/${space.id}/members?limit=2&before=${encodeURIComponent(page1.nextCursor)}`,
        headers: { authorization: `Bearer ${tokenOwner}` },
      })
    ).json();
    expect(page2.members).toHaveLength(1);
    const allIds = [...page1.members, ...page2.members].map((m: any) => m.userId);
    expect(new Set(allIds).size).toBe(3);
  });

  it('16. Voice channel join checks CONNECT permission and returns token from voice-service', async () => {
    const { space, channels, roles } = await createTestSpace('Voice Lounge');
    const voiceChan = channels.find((c: any) => c.kind === 'voice');
    const textChan = channels.find((c: any) => c.kind === 'text');
    const defaultRoleId = roles[0].id;
    await joinUserToSpace(space.id, tokenAlice);

    // Owner joins voice -> voice-service receives internal call and returns token
    const ownerVoice = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/channels/${voiceChan.id}/voice/join`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(ownerVoice.statusCode).toBe(200);
    expect(ownerVoice.json().roomName).toBe(`space_${space.id}_channel_${voiceChan.id}`);
    expect(ownerVoice.json().token).toContain(`space_${space.id}_channel_${voiceChan.id}`);

    // Joining text channel via voice endpoint -> 400 not_voice_channel
    const badKind = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/channels/${textChan.id}/voice/join`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(badKind.statusCode).toBe(400);

    // Deny CONNECT on voice channel -> Alice rejected 403, ADMINISTRATOR still passes
    await app.inject({
      method: 'PATCH',
      url: `/spaces/${space.id}/channels/${voiceChan.id}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: {
        permissionOverrides: [
          {
            targetType: 'role',
            targetId: defaultRoleId,
            allow: '0',
            deny: PermissionBits.CONNECT.toString(),
          },
        ],
      },
    });

    const aliceDenied = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/channels/${voiceChan.id}/voice/join`,
      headers: { authorization: `Bearer ${tokenAlice}` },
    });
    expect(aliceDenied.statusCode).toBe(403);
    expect(canConnectVoice(parsePermissions(aliceDenied.json().permissions || '0'))).toBe(false);
  });

  it('17. ADMINISTRATOR role overrides explicit channel denials and invalidates permissions cache', async () => {
    const { space, channels, roles } = await createTestSpace('Admin Bypass');
    const textChan = channels.find((c: any) => c.kind === 'text');
    const defaultRoleId = roles[0].id;
    await joinUserToSpace(space.id, tokenAlice);

    // Deny VIEW_CHANNEL and SEND_MESSAGES on textChan for everyone and Alice
    await app.inject({
      method: 'PATCH',
      url: `/spaces/${space.id}/channels/${textChan.id}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: {
        permissionOverrides: [
          {
            targetType: 'role',
            targetId: defaultRoleId,
            allow: '0',
            deny: (PermissionBits.VIEW_CHANNEL | PermissionBits.SEND_MESSAGES).toString(),
          },
          {
            targetType: 'member',
            targetId: aliceId,
            allow: '0',
            deny: ALL_PERMISSIONS.toString(),
          },
        ],
      },
    });

    const beforeAdmin = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/channels/${textChan.id}/permissions/${aliceId}`,
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
    });
    expect(canView(parsePermissions(beforeAdmin.json().permissions))).toBe(false);

    // Grant ADMINISTRATOR role to Alice
    const adminRole = (
      await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/roles`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'Admin', permissions: PermissionBits.ADMINISTRATOR.toString(), position: 9 },
      })
    ).json().role;

    await app.inject({
      method: 'PUT',
      url: `/spaces/${space.id}/members/${aliceId}/roles`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { roleIds: [adminRole.id] },
    });

    const afterAdmin = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/channels/${textChan.id}/permissions/${aliceId}`,
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
    });
    expect(parsePermissions(afterAdmin.json().permissions)).toBe(ALL_PERMISSIONS);
  });

  it('18. Platform-banned user receives 403 account_banned across spaces-service routes', async () => {
    await redis.set(
      `user:banned:${bannedGlobalUserId}`,
      JSON.stringify({ banned: true, reason: 'Platform suspension' }),
      'EX',
      300
    );

    const res = await app.inject({
      method: 'GET',
      url: '/spaces',
      headers: { authorization: `Bearer ${tokenGlobalBanned}` },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('account_banned');
  });

  it('19. Internal permissions endpoints require valid internal token or space membership', async () => {
    const { space } = await createTestSpace('Perm Auth');

    const badToken = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/permissions/${ownerId}`,
      headers: { 'x-internal-token': 'wrong-token' },
    });
    expect(badToken.statusCode).toBe(403);

    const nonMemberJwt = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/permissions/${ownerId}`,
      headers: { authorization: `Bearer ${tokenAlice}` },
    });
    expect(nonMemberJwt.statusCode).toBe(403);

    const nonMemberQuery = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/permissions/${aliceId}`,
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
    });
    expect(nonMemberQuery.statusCode).toBe(200);
    expect(nonMemberQuery.json().isMember).toBe(false);
    expect(nonMemberQuery.json().permissions).toBe('0');
  });

  it('20. Owner cannot ban self (400) or be banned by admin (403 cannot_ban_owner)', async () => {
    const { space } = await createTestSpace('Ban Guards');
    await joinUserToSpace(space.id, tokenAlice);

    const adminRole = (
      await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/roles`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'Banner', permissions: PermissionBits.BAN_MEMBERS.toString(), position: 4 },
      })
    ).json().role;
    await app.inject({
      method: 'PUT',
      url: `/spaces/${space.id}/members/${aliceId}/roles`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { roleIds: [adminRole.id] },
    });

    const selfBan = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/bans`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { userId: ownerId },
    });
    expect(selfBan.statusCode).toBe(400);

    const banOwner = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/bans`,
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: { userId: ownerId },
    });
    expect(banOwner.statusCode).toBe(403);
    expect(banOwner.json().error.code).toBe('cannot_ban_owner');
  });

  it('21. Validates invalid IDs cleanly (400 validation_error or 404 not_found) and rejects invalid permissions string', async () => {
    const { space } = await createTestSpace('Validation Checks');

    const badSpaceId = await app.inject({
      method: 'GET',
      url: '/spaces/not-an-objectid',
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(badSpaceId.statusCode).toBe(400);

    const badRolePerms = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/roles`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { name: 'Broken', permissions: 'abc' },
    });
    expect(badRolePerms.statusCode).toBe(400);

    const nonexistentSpace = await app.inject({
      method: 'GET',
      url: `/spaces/${new ObjectId().toHexString()}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(nonexistentSpace.statusCode).toBe(404);
  });

  it('22. Rejects creating channel with categoryId belonging to another space', async () => {
    const { space: s1, categories: c1 } = await createTestSpace('Space One');
    const { space: s2 } = await createTestSpace('Space Two');

    const crossCat = await app.inject({
      method: 'POST',
      url: `/spaces/${s2.id}/channels`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { name: 'cross', kind: 'voice', categoryId: c1[0].id },
    });
    expect(crossCat.statusCode).toBe(400);
    expect(crossCat.json().error.code).toBe('invalid_category');
  });

  it('23. GET /spaces/:id/invites lists invites with usage tracking and enforces permission', async () => {
    const { space } = await createTestSpace('Invite Listing');
    const inv = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/invites`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { maxUses: 5 },
    });
    expect(inv.statusCode).toBe(201);
    const code = inv.json().invite.code;

    await app.inject({
      method: 'POST',
      url: `/spaces/join/${code}`,
      headers: { authorization: `Bearer ${tokenAlice}` },
    });

    const listRes = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/invites`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(listRes.statusCode).toBe(200);
    const found = listRes.json().invites.find((i: any) => i.code === code);
    expect(found).toBeTruthy();
    expect(found.uses).toBe(1);

    const aliceList = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/invites`,
      headers: { authorization: `Bearer ${tokenAlice}` },
    });
    expect(aliceList.statusCode).toBe(403);
  });

  it('24. GET /spaces/:id/bans lists active bans with reason and excludes unbanned users', async () => {
    const { space } = await createTestSpace('Ban Listing');
    await joinUserToSpace(space.id, tokenAlice);

    const banRes = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/bans`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { userId: aliceId, reason: 'Posting spam links' },
    });
    expect(banRes.statusCode).toBe(201);

    const bansList = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/bans`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(bansList.statusCode).toBe(200);
    expect(bansList.json().bans).toHaveLength(1);
    expect(bansList.json().bans[0].userId).toBe(aliceId);
    expect(bansList.json().bans[0].reason).toBe('Posting spam links');

    await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}/bans/${aliceId}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });

    const afterUnban = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/bans`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(afterUnban.statusCode).toBe(200);
    expect(afterUnban.json().bans).toHaveLength(0);
  });

  it('25. Multiple assigned roles combine additively and role override beats @everyone deny', async () => {
    const { space, roles, channels } = await createTestSpace('Additive Roles');
    const defaultRoleId = roles[0].id;
    const textChan = channels.find((c: any) => c.kind === 'text');
    await joinUserToSpace(space.id, tokenAlice);

    const r1 = (
      await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/roles`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'FileSender', permissions: PermissionBits.ATTACH_FILES.toString(), position: 2 },
      })
    ).json().role;

    const r2 = (
      await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/roles`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'ChannelMgr', permissions: PermissionBits.MANAGE_CHANNELS.toString(), position: 3 },
      })
    ).json().role;

    await app.inject({
      method: 'PUT',
      url: `/spaces/${space.id}/members/${aliceId}/roles`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { roleIds: [r1.id, r2.id] },
    });

    await app.inject({
      method: 'PATCH',
      url: `/spaces/${space.id}/channels/${textChan.id}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: {
        permissionOverrides: [
          { targetType: 'role', targetId: defaultRoleId, allow: '0', deny: PermissionBits.SEND_MESSAGES.toString() },
          { targetType: 'role', targetId: r1.id, allow: PermissionBits.SEND_MESSAGES.toString(), deny: '0' },
        ],
      },
    });

    const permRes = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/channels/${textChan.id}/permissions/${aliceId}`,
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
    });
    expect(permRes.statusCode).toBe(200);
    const effective = parsePermissions(permRes.json().permissions);
    expect(canManageChannels(effective)).toBe(true);
    expect(canSend(effective)).toBe(true);
  });

  it('26. Channel PATCH edits topic/position and DELETE excludes channel and returns 404 on repeat delete', async () => {
    const { space, categories } = await createTestSpace('Channel Lifecycle');
    const createRes = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/channels`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { name: 'dev-ops', kind: 'text', topic: 'Old topic' },
    });
    expect(createRes.statusCode).toBe(201);
    const chId = createRes.json().channel.id;

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/spaces/${space.id}/channels/${chId}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { name: 'devops-alerts', topic: 'New topic', position: 7, categoryId: categories[0].id },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().channel.name).toBe('devops-alerts');
    expect(patchRes.json().channel.topic).toBe('New topic');
    expect(patchRes.json().channel.position).toBe(7);
    expect(patchRes.json().channel.categoryId).toBe(categories[0].id);

    const del1 = await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}/channels/${chId}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(del1.statusCode).toBe(204);

    const del2 = await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}/channels/${chId}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(del2.statusCode).toBe(404);
  });

  it('27. Role hierarchy stops lower BAN_MEMBERS moderator from banning equal/higher ranked member', async () => {
    const { space } = await createTestSpace('Ban Hierarchy');
    await joinUserToSpace(space.id, tokenAlice);
    await joinUserToSpace(space.id, tokenBob);

    const modRole = (
      await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/roles`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'JuniorMod', permissions: PermissionBits.BAN_MEMBERS.toString(), position: 2 },
      })
    ).json().role;
    const leadRole = (
      await app.inject({
        method: 'POST',
        url: `/spaces/${space.id}/roles`,
        headers: { authorization: `Bearer ${tokenOwner}` },
        payload: { name: 'LeadMod', permissions: PermissionBits.MANAGE_SPACE.toString(), position: 6 },
      })
    ).json().role;

    await app.inject({
      method: 'PUT',
      url: `/spaces/${space.id}/members/${aliceId}/roles`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { roleIds: [modRole.id] },
    });
    await app.inject({
      method: 'PUT',
      url: `/spaces/${space.id}/members/${bobId}/roles`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { roleIds: [leadRole.id] },
    });

    const banHigher = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/bans`,
      headers: { authorization: `Bearer ${tokenAlice}` },
      payload: { userId: bobId, reason: 'Attempt' },
    });
    expect(banHigher.statusCode).toBe(403);
    expect(banHigher.json().error.code).toBe('insufficient_role_hierarchy');
  });

  it('28. Non-member and non-owner cannot edit or delete space and owner flag shows properly in members list', async () => {
    const { space } = await createTestSpace('Owner Flag & Auth');
    await joinUserToSpace(space.id, tokenAlice);

    const memRes = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/members`,
      headers: { authorization: `Bearer ${tokenAlice}` },
    });
    expect(memRes.statusCode).toBe(200);
    const ownerEntry = memRes.json().members.find((m: any) => m.userId === ownerId);
    const aliceEntry = memRes.json().members.find((m: any) => m.userId === aliceId);
    expect(ownerEntry.isOwner).toBe(true);
    expect(aliceEntry.isOwner).toBe(false);

    const aliceDel = await app.inject({
      method: 'DELETE',
      url: `/spaces/${space.id}`,
      headers: { authorization: `Bearer ${tokenAlice}` },
    });
    expect(aliceDel.statusCode).toBe(403);
  });

  it('29. Voice channel join rejects text channel (400) and rejects non-member (403)', async () => {
    const { space, channels } = await createTestSpace('Voice Join Guards');
    const textChan = channels.find((c: any) => c.kind === 'text');
    const voiceChan = channels.find((c: any) => c.kind === 'voice');

    const textJoin = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/channels/${textChan.id}/voice/join`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(textJoin.statusCode).toBe(400);

    const nonMemberJoin = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/channels/${voiceChan.id}/voice/join`,
      headers: { authorization: `Bearer ${tokenCharlie}` },
    });
    expect(nonMemberJoin.statusCode).toBe(403);
  });

  it('30. Space PATCH supports iconKey and bannerKey updates while preserving memberCount', async () => {
    const { space } = await createTestSpace('Public Discover');
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/spaces/${space.id}`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: {
        name: 'Public Engineers',
        description: 'Open community',
        iconKey: 'spaces/icons/eng.png',
        bannerKey: 'spaces/banners/eng.png',
      },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().space.name).toBe('Public Engineers');
    expect(patchRes.json().space.description).toBe('Open community');
    expect(patchRes.json().space.iconKey).toBe('spaces/icons/eng.png');
    expect(patchRes.json().space.bannerKey).toBe('spaces/banners/eng.png');
    expect(patchRes.json().space.memberCount).toBe(1);
  });

  it('31. GET /internal/analytics/spaces returns aggregate counts with valid internal token', async () => {
    await createTestSpace('Stats Space');

    const denied = await app.inject({
      method: 'GET',
      url: '/internal/analytics/spaces',
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(denied.statusCode).toBe(403);

    const res = await app.inject({
      method: 'GET',
      url: '/internal/analytics/spaces',
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().spaces).toBeGreaterThanOrEqual(1);
    expect(res.json().activeSpaces).toBeGreaterThanOrEqual(1);
    expect(res.json().members).toBeGreaterThanOrEqual(1);
  });
});
