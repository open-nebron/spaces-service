import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { ObjectId, type Db, type MongoClient } from 'mongodb';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import { PermissionBits } from '@nebron/permissions';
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

describe('SPACES-3: Voice State, Server Moderation, AFK Channel, Voice Preferences', () => {
  let app: FastifyInstance;
  let client: MongoClient;
  let db: Db;
  let redis: Redis;
  let mocks: MockIntegrationServers;
  let coreMockServer: http.Server;
  let voiceMockServer: http.Server;
  let publisher: SpacesEventPublisher;
  let service: SpacesService;
  let eventStreamKey: string;

  const ownerId = new ObjectId().toHexString();
  const memberId = new ObjectId().toHexString();
  const modId = new ObjectId().toHexString();
  const outsiderId = new ObjectId().toHexString();

  let tokenOwner: string;
  let tokenMember: string;
  let tokenMod: string;
  let tokenOutsider: string;

  let voiceParticipantsFetchCount = 0;
  let lastVoiceJoinBody: any = null;
  let lastVoiceModerateBody: any = null;
  let lastVoiceLeaveBody: any = null;
  let mockParticipantsResponse: any[] = [];

  beforeAll(async () => {
    await mongoDb.closeMongo();
    const dbName = `test_spaces_polish3_${crypto.randomUUID().replace(/-/g, '')}`;
    const conn = await mongoDb.connectMongo(`mongodb://127.0.0.1:27017/${dbName}`);
    client = conn.client;
    db = conn.db;

    redis = getRedisClient();
    eventStreamKey = `test.spaces.polish3.${crypto.randomUUID().slice(0, 8)}`;

    const jwks = await getTestJwks();
    jwksService.setLocalJwks(jwks);

    tokenOwner = await createSpacesToken(ownerId);
    tokenMember = await createSpacesToken(memberId);
    tokenMod = await createSpacesToken(modId);
    tokenOutsider = await createSpacesToken(outsiderId);

    mocks = await startMockIntegrationServers(env.INTERNAL_TOKEN);

    coreMockServer = http.createServer((req, res) => {
      const m = req.url?.match(/^\/users\/([^/?]+)$/);
      if (m) {
        const uid = decodeURIComponent(m[1]);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            userId: uid,
            username: `user_${uid.slice(0, 6)}`,
            name: `User ${uid.slice(0, 4)}`,
            avatarUrl: null,
            verified: false,
            isPrivate: false,
            privacy: { showOnlineStatus: 'everyone' },
            online: true,
          })
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => coreMockServer.listen(0, '127.0.0.1', resolve));
    const coreUrl = `http://127.0.0.1:${(coreMockServer.address() as AddressInfo).port}`;

    voiceMockServer = http.createServer((req, res) => {
      let rawBody = '';
      req.on('data', (chunk) => {
        rawBody += chunk.toString();
      });
      req.on('end', () => {
        const url = req.url || '';
        const parsedBody = rawBody ? JSON.parse(rawBody) : {};

        if (url.endsWith('/voice-participants') && req.method === 'GET') {
          voiceParticipantsFetchCount++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              participants: mockParticipantsResponse,
              count: mockParticipantsResponse.length,
            })
          );
          return;
        }

        if (url.endsWith('/join') && req.method === 'POST') {
          lastVoiceJoinBody = parsedBody;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              token: 'lk-test-token',
              roomName: 'space_test_channel_test',
              livekitUrl: 'ws://localhost:7880',
              canPublish: !parsedBody.isAfkChannel,
              canPublishVideo: !parsedBody.isAfkChannel,
              videoLimitReached: false,
              videoLimit: 25,
              serverMuted: false,
              serverDeafened: false,
            })
          );
          return;
        }

        if (url.endsWith('/moderate') && req.method === 'POST') {
          lastVoiceModerateBody = parsedBody;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              serverMuted: Boolean(parsedBody.serverMuted),
              serverDeafened: Boolean(parsedBody.serverDeafened),
            })
          );
          return;
        }

        if (url.endsWith('/leave') && req.method === 'POST') {
          lastVoiceLeaveBody = parsedBody;
          res.writeHead(204).end();
          return;
        }

        res.writeHead(404).end();
      });
    });
    await new Promise<void>((resolve) => voiceMockServer.listen(0, '127.0.0.1', resolve));
    const voiceUrl = `http://127.0.0.1:${(voiceMockServer.address() as AddressInfo).port}`;

    publisher = new SpacesEventPublisher(redis, eventStreamKey);
    service = new SpacesService(db, publisher, {
      chatUrl: mocks.chatUrl,
      voiceUrl,
      coreUrl,
      internalToken: env.INTERNAL_TOKEN,
      redis,
    });

    app = await buildApp({ spacesService: service });
    await app.ready();
  });

  beforeEach(async () => {
    voiceParticipantsFetchCount = 0;
    lastVoiceJoinBody = null;
    lastVoiceModerateBody = null;
    lastVoiceLeaveBody = null;
    mockParticipantsResponse = [];
    for (const uid of [ownerId, memberId, modId, outsiderId]) {
      await redis.del(`space:user_summary:${uid}`);
    }
  });

  afterAll(async () => {
    await redis.del(eventStreamKey);
    if (app) await app.close();
    if (mocks) await mocks.close();
    await new Promise<void>((resolve) => coreMockServer.close(() => resolve()));
    await new Promise<void>((resolve) => voiceMockServer.close(() => resolve()));
    if (db) await db.dropDatabase();
    await mongoDb.closeMongo();
    await closeRedis();
  });

  async function createSpaceWithChannels(name: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/spaces',
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { name },
    });
    const created = res.json();
    const inv = await app.inject({
      method: 'POST',
      url: `/spaces/${created.space.id}/invites`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: {},
    });
    const code = inv.json().invite.code;
    await app.inject({
      method: 'POST',
      url: `/spaces/join/${code}`,
      headers: { authorization: `Bearer ${tokenMember}` },
    });
    await app.inject({
      method: 'POST',
      url: `/spaces/join/${code}`,
      headers: { authorization: `Bearer ${tokenMod}` },
    });

    const voiceChRes = await app.inject({
      method: 'POST',
      url: `/spaces/${created.space.id}/channels`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { name: 'Lounge', kind: 'voice' },
    });
    const afkChRes = await app.inject({
      method: 'POST',
      url: `/spaces/${created.space.id}/channels`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { name: 'AFK Room', kind: 'voice' },
    });

    return {
      space: created.space,
      textChannel: created.channels.find((c: any) => c.kind === 'text'),
      voiceChannel: voiceChRes.json().channel,
      afkChannel: afkChRes.json().channel,
    };
  }

  it('serves GET /spaces/:id/channels/:chId/voice-state with 5s Redis caching and validates channel kind & membership', async () => {
    const { space, textChannel, voiceChannel } = await createSpaceWithChannels('Voice State Space');
    mockParticipantsResponse = [
      {
        userId: memberId,
        username: 'member1',
        name: 'Member One',
        muted: false,
        deafened: false,
        serverMuted: false,
        serverDeafened: false,
        video: true,
        speaking: true,
        verified: false,
        joinedAt: new Date().toISOString(),
      },
    ];

    // Text channel rejected
    const badKind = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/channels/${textChannel.id}/voice-state`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(badKind.statusCode).toBe(400);

    // Non-member rejected
    const outsider = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/channels/${voiceChannel.id}/voice-state`,
      headers: { authorization: `Bearer ${tokenOutsider}` },
    });
    expect(outsider.statusCode).toBe(403);

    // First call hits voice-service
    const res1 = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/channels/${voiceChannel.id}/voice-state`,
      headers: { authorization: `Bearer ${tokenMember}` },
    });
    expect(res1.statusCode).toBe(200);
    expect(res1.json()).toMatchObject({
      count: 1,
      videoLimit: 25,
      participants: [{ userId: memberId, video: true, speaking: true }],
    });
    expect(voiceParticipantsFetchCount).toBe(1);

    // Second call uses 5s Redis cache (no additional HTTP fetch)
    const res2 = await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/channels/${voiceChannel.id}/voice-state`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(res2.statusCode).toBe(200);
    expect(voiceParticipantsFetchCount).toBe(1);
  });

  it('gates server mute/deafen by MUTE_MEMBERS/DEAFEN_MEMBERS, invalidates cache, and forwards leave', async () => {
    const { space, voiceChannel } = await createSpaceWithChannels('Mod Space');

    // Member without perms cannot server-mute
    const forbiddenRes = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/channels/${voiceChannel.id}/voice/participants/${memberId}/moderate`,
      headers: { authorization: `Bearer ${tokenMember}` },
      payload: { serverMuted: true },
    });
    expect(forbiddenRes.statusCode).toBe(403);

    // Grant MUTE_MEMBERS only to modId
    const muteRoleRes = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/roles`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { name: 'Voice Mod', permissions: PermissionBits.MUTE_MEMBERS.toString() },
    });
    expect(muteRoleRes.statusCode).toBe(201);
    const muteRoleId = muteRoleRes.json().role.id;
    await app.inject({
      method: 'PUT',
      url: `/spaces/${space.id}/members/${modId}/roles`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { roleIds: [muteRoleId] },
    });

    // Warm voice-state cache
    await app.inject({
      method: 'GET',
      url: `/spaces/${space.id}/channels/${voiceChannel.id}/voice-state`,
      headers: { authorization: `Bearer ${tokenOwner}` },
    });
    expect(await redis.get(`space:voice_state:${space.id}:${voiceChannel.id}`)).toBeTruthy();

    // Moderator can server-mute -> cache cleared
    const okMute = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/channels/${voiceChannel.id}/voice/participants/${memberId}/moderate`,
      headers: { authorization: `Bearer ${tokenMod}` },
      payload: { serverMuted: true },
    });
    expect(okMute.statusCode).toBe(200);
    expect(okMute.json()).toEqual({ ok: true, serverMuted: true, serverDeafened: false });
    expect(lastVoiceModerateBody).toEqual({ serverMuted: true });
    expect(await redis.get(`space:voice_state:${space.id}:${voiceChannel.id}`)).toBeNull();

    // Moderator without DEAFEN_MEMBERS still allowed if owner, or wait: service checks MUTE_MEMBERS OR DEAFEN_MEMBERS for deafen; owner definitely allowed
    const ownerDeafen = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/channels/${voiceChannel.id}/voice/participants/${memberId}/moderate`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { serverDeafened: true },
    });
    expect(ownerDeafen.statusCode).toBe(200);
    expect(lastVoiceModerateBody).toEqual({ serverDeafened: true });

    // Leave forwards userId to voice-service
    const leaveRes = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/channels/${voiceChannel.id}/voice/leave`,
      headers: { authorization: `Bearer ${tokenMember}` },
    });
    expect(leaveRes.statusCode).toBe(204);
    expect(lastVoiceLeaveBody).toEqual({ userId: memberId });
  });

  it('configures AFK channel with MANAGE_SPACE, serves internal endpoint, and flags AFK on voice join', async () => {
    const { space, textChannel, voiceChannel, afkChannel } = await createSpaceWithChannels('AFK Space');

    // Member cannot update AFK settings
    const forb = await app.inject({
      method: 'PATCH',
      url: `/spaces/${space.id}/afk`,
      headers: { authorization: `Bearer ${tokenMember}` },
      payload: { channelId: afkChannel.id, timeoutSeconds: 600 },
    });
    expect(forb.statusCode).toBe(403);

    // Text channel cannot be AFK channel
    const badCh = await app.inject({
      method: 'PATCH',
      url: `/spaces/${space.id}/afk`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { channelId: textChannel.id, timeoutSeconds: 600 },
    });
    expect(badCh.statusCode).toBe(400);

    // Owner configures AFK channel + timeout
    const okAfk = await app.inject({
      method: 'PATCH',
      url: `/spaces/${space.id}/afk`,
      headers: { authorization: `Bearer ${tokenOwner}` },
      payload: { channelId: afkChannel.id, timeoutSeconds: 600 },
    });
    expect(okAfk.statusCode).toBe(200);
    expect(okAfk.json()).toEqual({ afkChannelId: afkChannel.id, afkTimeoutSeconds: 600 });

    // Internal endpoint requires internal token
    const noToken = await app.inject({
      method: 'GET',
      url: `/internal/spaces/${space.id}/afk`,
      headers: { authorization: `Bearer ${tokenMember}` },
    });
    expect(noToken.statusCode).toBe(403);

    const internalAfk = await app.inject({
      method: 'GET',
      url: `/internal/spaces/${space.id}/afk`,
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
    });
    expect(internalAfk.statusCode).toBe(200);
    expect(internalAfk.json()).toEqual({ afkChannelId: afkChannel.id, afkTimeoutSeconds: 600 });

    // Joining normal voice channel sets isAfkChannel=false; joining AFK channel sets isAfkChannel=true
    await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/channels/${voiceChannel.id}/voice/join`,
      headers: { authorization: `Bearer ${tokenMember}` },
    });
    expect(lastVoiceJoinBody.isAfkChannel).toBe(false);

    const afkJoin = await app.inject({
      method: 'POST',
      url: `/spaces/${space.id}/channels/${afkChannel.id}/voice/join`,
      headers: { authorization: `Bearer ${tokenMember}` },
    });
    expect(afkJoin.statusCode).toBe(200);
    expect(lastVoiceJoinBody.isAfkChannel).toBe(true);
    expect(afkJoin.json().canPublish).toBe(false);
  });

  it('persists user voice preferences (PTT + AFK opt-out) via user & internal endpoints', async () => {
    // Defaults
    const defRes = await app.inject({
      method: 'GET',
      url: '/users/me/voice-preferences',
      headers: { authorization: `Bearer ${tokenMember}` },
    });
    expect(defRes.statusCode).toBe(200);
    expect(defRes.json()).toEqual({
      userId: memberId,
      pushToTalk: false,
      pttKey: '`',
      afkAutoMove: true,
    });

    // Update PTT & opt-out
    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/users/me/voice-preferences',
      headers: { authorization: `Bearer ${tokenMember}` },
      payload: { pushToTalk: true, pttKey: 'KeyV', afkAutoMove: false },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json()).toEqual({
      userId: memberId,
      pushToTalk: true,
      pttKey: 'KeyV',
      afkAutoMove: false,
    });

    // Internal endpoint reads updated preferences
    const internalRes = await app.inject({
      method: 'GET',
      url: `/internal/users/${memberId}/voice-preferences`,
      headers: { 'x-internal-token': env.INTERNAL_TOKEN },
    });
    expect(internalRes.statusCode).toBe(200);
    expect(internalRes.json()).toEqual({
      userId: memberId,
      pushToTalk: true,
      pttKey: 'KeyV',
      afkAutoMove: false,
    });
  });
});
