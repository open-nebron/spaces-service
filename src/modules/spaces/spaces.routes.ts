import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticateOptional, authenticateOrInternal, authenticateRequest } from '../../auth/hook.js';
import { ForbiddenError } from '../../utils/errors.js';
import {
  assignMemberRolesSchema,
  auditLogQuerySchema,
  banUserSchema,
  bulkMemberRolesSchema,
  createCategorySchema,
  createChannelSchema,
  createFromTemplateSchema,
  createInviteSchema,
  createRoleSchema,
  createSpaceSchema,
  discoverSpacesQuerySchema,
  editCategorySchema,
  editChannelSchema,
  editRoleSchema,
  editSpaceSchema,
  emojiConfirmSchema,
  emojiUploadUrlSchema,
  joinRequestsQuerySchema,
  membersQuerySchema,
  moderateVoiceParticipantSchema,
  muteBodySchema,
  rejectJoinRequestSchema,
  reorderSchema,
  resolveMentionsSchema,
  setSpaceEncryptionSchema,
  singleUserIdParamSchema,
  spaceAnalyticsQuerySchema,
  spaceAssetUploadUrlSchema,
  spaceCategoryParamSchema,
  spaceChannelParamSchema,
  spaceChannelUserParamSchema,
  spaceEmojiParamSchema,
  spaceIdParamSchema,
  spaceRequestParamSchema,
  spaceRoleParamSchema,
  spaceUserParamSchema,
  updateAfkSchema,
  updateNicknameSchema,
  updateVoicePreferencesSchema,
  welcomeScreenSchema,
} from './spaces.schema.js';
import { SpacesService, defaultSpacesService } from './spaces.service.js';

export const spacesRoutes: FastifyPluginAsync<{ service?: SpacesService }> = async (
  app: FastifyInstance,
  opts
) => {
  const service = opts.service ?? defaultSpacesService;

  // POST /spaces — create space with default @everyone role and #general + General voice channels
  app.post('/spaces', { preHandler: [authenticateRequest] }, async (request, reply) => {
    const body = createSpaceSchema.parse(request.body);
    const created = await service.createSpace(request.user.userId, body);
    return reply.status(201).send(created);
  });

  // GET /spaces — list current user's spaces
  app.get('/spaces', { preHandler: [authenticateRequest] }, async (request, reply) => {
    const spaces = await service.listMySpaces(request.user.userId);
    return reply.status(200).send({ spaces });
  });

  // POST /spaces/from-template — create space from template (before :id routes)
  app.post('/spaces/from-template', { preHandler: [authenticateRequest] }, async (request, reply) => {
    const body = createFromTemplateSchema.parse(request.body ?? {});
    const created = await service.createSpaceFromTemplate(request.user.userId, body);
    return reply.status(201).send(created);
  });

  // GET /spaces/discover — public directory of spaces (before :id routes)
  app.get('/spaces/discover', { preHandler: [authenticateOptional] }, async (request, reply) => {
    const query = discoverSpacesQuerySchema.parse(request.query ?? {});
    const res = await service.discoverSpaces(query, request.user?.userId);
    return reply.status(200).send(res);
  });

  // GET /spaces/invites/:code/preview — public preview metadata for invite links (SEO/OG)
  app.get<{ Params: { code: string } }>(
    '/spaces/invites/:code/preview',
    { preHandler: [authenticateOptional] },
    async (request, reply) => {
      const code = request.params.code?.trim();
      const preview = await service.getInvitePreview(code);
      return reply.status(200).send(preview);
    }
  );

  // POST /spaces/join/:code — join space via invite code (registered before :id ambiguity)
  app.post<{ Params: { code: string } }>(
    '/spaces/join/:code',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const code = request.params.code?.trim();
      const res = await service.joinViaInvite(code, request.user.userId);
      return reply.status(200).send(res);
    }
  );

  // GET /spaces/:id/preview — public/private preview card for non-members
  app.get<{ Params: { id: string } }>(
    '/spaces/:id/preview',
    { preHandler: [authenticateOptional] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const preview = await service.getSpacePreview(id, request.user?.userId);
      return reply.status(200).send(preview);
    }
  );

  // GET /spaces/:id/open — no-login, no-join read-only view of an open community space
  app.get<{ Params: { id: string } }>(
    '/spaces/:id/open',
    { preHandler: [authenticateOptional] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const data = await service.getOpenSpace(id, request.user?.userId);
      return reply.status(200).send(data);
    }
  );

  // GET /spaces/:id/open/channels/:chId/messages — public messages for open community channels
  app.get<{
    Params: { id: string; chId: string };
    Querystring: { limit?: string; before?: string };
  }>(
    '/spaces/:id/open/channels/:chId/messages',
    { preHandler: [authenticateOptional] },
    async (request, reply) => {
      const { id, chId } = spaceChannelParamSchema.parse(request.params);
      const limit = request.query?.limit ? Number(request.query.limit) : undefined;
      const before = request.query?.before?.trim() || undefined;
      const data = await service.getOpenChannelMessages(id, chId, { limit, before });
      return reply.status(200).send(data);
    }
  );

  // GET /spaces/:id — space metadata + visible channels + roles + myPermissions
  app.get<{ Params: { id: string } }>(
    '/spaces/:id',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const detail = await service.getSpaceDetail(id, request.user.userId);
      return reply.status(200).send(detail);
    }
  );

  // PATCH /spaces/:id — edit space (MANAGE_SPACE)
  app.patch<{ Params: { id: string } }>(
    '/spaces/:id',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const body = editSpaceSchema.parse(request.body);
      const updated = await service.editSpace(id, request.user.userId, body);
      return reply.status(200).send({ space: updated });
    }
  );

  // POST /spaces/:id/encryption — enable or disable Space-level channel encryption
  app.post<{ Params: { id: string } }>(
    '/spaces/:id/encryption',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const { enabled } = setSpaceEncryptionSchema.parse(request.body);
      const updated = await service.setSpaceEncryption(id, request.user.userId, enabled);
      return reply.status(200).send({ space: updated });
    }
  );

  // DELETE /spaces/:id — delete space (owner only)
  app.delete<{ Params: { id: string } }>(
    '/spaces/:id',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      await service.deleteSpace(id, request.user.userId);
      return reply.status(204).send();
    }
  );

  // Invites
  app.post<{ Params: { id: string } }>(
    '/spaces/:id/invites',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const body = createInviteSchema.parse(request.body ?? {});
      const invite = await service.createInvite(id, request.user.userId, body);
      return reply.status(201).send({ invite });
    }
  );

  app.get<{ Params: { id: string } }>(
    '/spaces/:id/invites',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const invites = await service.listInvites(id, request.user.userId);
      return reply.status(200).send({ invites });
    }
  );

  app.delete<{ Params: { id: string; code: string } }>(
    '/spaces/:id/invites/:code',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      await service.revokeInvite(id, request.user.userId, request.params.code);
      return reply.status(204).send();
    }
  );

  app.post<{ Params: { id: string; code: string } }>(
    '/spaces/:id/invites/:code/revoke',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      await service.revokeInvite(id, request.user.userId, request.params.code);
      return reply.status(204).send();
    }
  );

  // Members & Bans
  app.get<{ Params: { id: string } }>(
    '/spaces/:id/members',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const query = membersQuerySchema.parse(request.query);
      const res = await service.listMembers(id, request.user.userId, query.limit, query.before);
      return reply.status(200).send(res);
    }
  );

  app.delete<{ Params: { id: string; userId: string } }>(
    '/spaces/:id/members/:userId',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, userId } = spaceUserParamSchema.parse(request.params);
      await service.kickMember(id, request.user.userId, userId);
      return reply.status(204).send();
    }
  );

  // PATCH /spaces/:id/members/me — update own per-space nickname
  app.patch<{ Params: { id: string } }>(
    '/spaces/:id/members/me',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const body = updateNicknameSchema.parse(request.body ?? {});
      await service.updateMyNickname(id, request.user.userId, body.nickname);
      return reply.status(204).send();
    }
  );

  // PATCH /spaces/:id/members/:userId/nickname — admin update member nickname (MANAGE_NICKNAMES)
  app.patch<{ Params: { id: string; userId: string } }>(
    '/spaces/:id/members/:userId/nickname',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, userId } = spaceUserParamSchema.parse(request.params);
      const body = updateNicknameSchema.parse(request.body ?? {});
      await service.updateMemberNickname(id, request.user.userId, userId, body.nickname);
      return reply.status(204).send();
    }
  );

  app.post<{ Params: { id: string } }>(
    '/spaces/:id/bans',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const body = banUserSchema.parse(request.body);
      await service.banMember(id, request.user.userId, body.userId, body.reason);
      return reply.status(201).send({ banned: true, userId: body.userId });
    }
  );

  app.get<{ Params: { id: string } }>(
    '/spaces/:id/bans',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const bans = await service.listBans(id, request.user.userId);
      return reply.status(200).send({ bans });
    }
  );

  app.delete<{ Params: { id: string; userId: string } }>(
    '/spaces/:id/bans/:userId',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, userId } = spaceUserParamSchema.parse(request.params);
      await service.unbanMember(id, request.user.userId, userId);
      return reply.status(204).send();
    }
  );

  // Roles
  app.get<{ Params: { id: string } }>(
    '/spaces/:id/roles',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const roles = await service.listRoles(id, request.user.userId);
      return reply.status(200).send({ roles });
    }
  );

  app.post<{ Params: { id: string } }>(
    '/spaces/:id/roles',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const body = createRoleSchema.parse(request.body);
      const role = await service.createRole(id, request.user.userId, body);
      return reply.status(201).send({ role });
    }
  );

  app.patch<{ Params: { id: string; roleId: string } }>(
    '/spaces/:id/roles/:roleId',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, roleId } = spaceRoleParamSchema.parse(request.params);
      const body = editRoleSchema.parse(request.body);
      const role = await service.editRole(id, request.user.userId, roleId, body);
      return reply.status(200).send({ role });
    }
  );

  app.delete<{ Params: { id: string; roleId: string } }>(
    '/spaces/:id/roles/:roleId',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, roleId } = spaceRoleParamSchema.parse(request.params);
      await service.deleteRole(id, request.user.userId, roleId);
      return reply.status(204).send();
    }
  );

  app.put<{ Params: { id: string; userId: string } }>(
    '/spaces/:id/members/:userId/roles',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, userId } = spaceUserParamSchema.parse(request.params);
      const body = assignMemberRolesSchema.parse(request.body);
      const roleIds = body.roleIds ?? body.roles ?? [];
      const member = await service.assignMemberRoles(id, request.user.userId, userId, roleIds);
      return reply.status(200).send({ member });
    }
  );

  // Categories (register reorder BEFORE :catId param routes)
  app.post<{ Params: { id: string } }>(
    '/spaces/:id/categories/reorder',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const body = reorderSchema.parse(request.body ?? {});
      const categories = await service.reorderCategories(id, request.user.userId, body.order);
      return reply.status(200).send({ categories });
    }
  );

  app.post<{ Params: { id: string } }>(
    '/spaces/:id/categories',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const body = createCategorySchema.parse(request.body);
      const category = await service.createCategory(id, request.user.userId, body);
      return reply.status(201).send({ category });
    }
  );

  app.post<{ Params: { id: string; catId: string } }>(
    '/spaces/:id/categories/:catId/channels/reorder',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, catId } = spaceCategoryParamSchema.parse(request.params);
      const body = reorderSchema.parse(request.body ?? {});
      const channels = await service.reorderChannels(id, request.user.userId, catId, body.order);
      return reply.status(200).send({ channels });
    }
  );

  app.patch<{ Params: { id: string; catId: string } }>(
    '/spaces/:id/categories/:catId',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, catId } = spaceCategoryParamSchema.parse(request.params);
      const body = editCategorySchema.parse(request.body);
      const category = await service.editCategory(id, request.user.userId, catId, body);
      return reply.status(200).send({ category });
    }
  );

  app.delete<{ Params: { id: string; catId: string } }>(
    '/spaces/:id/categories/:catId',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, catId } = spaceCategoryParamSchema.parse(request.params);
      await service.deleteCategory(id, request.user.userId, catId);
      return reply.status(204).send();
    }
  );

  // Channels
  app.get<{ Params: { id: string } }>(
    '/spaces/:id/channels',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const channels = await service.listChannels(id, request.user.userId);
      return reply.status(200).send({ channels });
    }
  );

  app.post<{ Params: { id: string } }>(
    '/spaces/:id/channels',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const body = createChannelSchema.parse(request.body);
      const channel = await service.createChannel(id, request.user.userId, body);
      return reply.status(201).send({ channel });
    }
  );

  app.patch<{ Params: { id: string; chId: string } }>(
    '/spaces/:id/channels/:chId',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, chId } = spaceChannelParamSchema.parse(request.params);
      const body = editChannelSchema.parse(request.body);
      const channel = await service.editChannel(id, request.user.userId, chId, body);
      return reply.status(200).send({ channel });
    }
  );

  app.delete<{ Params: { id: string; chId: string } }>(
    '/spaces/:id/channels/:chId',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, chId } = spaceChannelParamSchema.parse(request.params);
      await service.deleteChannel(id, request.user.userId, chId);
      return reply.status(204).send();
    }
  );

  // Voice channel join token endpoint (delegates to voice-service /internal/spaces/:spaceId/channels/:chId/join)
  app.post<{ Params: { id: string; chId: string } }>(
    '/spaces/:id/channels/:chId/voice/join',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, chId } = spaceChannelParamSchema.parse(request.params);
      const tokenData = await service.joinVoiceChannel(id, chId, request.user.userId);
      return reply.status(200).send(tokenData);
    }
  );

  // Voice channel leave notification (clears Redis voice participant & space mod state)
  app.post<{ Params: { id: string; chId: string } }>(
    '/spaces/:id/channels/:chId/voice/leave',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, chId } = spaceChannelParamSchema.parse(request.params);
      await service.leaveVoiceChannel(id, chId, request.user.userId);
      return reply.status(204).send();
    }
  );

  // Active friends/DM peers currently in Space voice channels (with Join button only for common spaces)
  app.post(
    '/voice/active-friends',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const bodySchema = z.object({
        userIds: z.array(z.string()).max(500),
      });
      const parsed = bodySchema.parse(request.body ?? {});
      const result = await service.getActiveFriendsInVoice(request.user.userId, parsed.userIds);
      return reply.status(200).send(result);
    }
  );

  // Voice channel participant list / state (cached 5s)
  app.get<{ Params: { id: string; chId: string } }>(
    '/spaces/:id/channels/:chId/voice-state',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, chId } = spaceChannelParamSchema.parse(request.params);
      const state = await service.getVoiceState(id, chId, request.user.userId);
      return reply.status(200).send(state);
    }
  );

  // Admin server-mute / server-deafen participant (MUTE_MEMBERS / DEAFEN_MEMBERS)
  app.post<{ Params: { id: string; chId: string; userId: string } }>(
    '/spaces/:id/channels/:chId/voice/participants/:userId/moderate',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, chId, userId } = spaceChannelUserParamSchema.parse(request.params);
      const body = moderateVoiceParticipantSchema.parse(request.body ?? {});
      const result = await service.moderateVoiceParticipant(
        id,
        chId,
        userId,
        request.user.userId,
        body
      );
      return reply.status(200).send(result);
    }
  );

  // AFK channel configuration (MANAGE_SPACE)
  app.patch<{ Params: { id: string } }>(
    '/spaces/:id/afk',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const body = updateAfkSchema.parse(request.body ?? {});
      const afk = await service.updateAfkConfig(id, request.user.userId, body);
      return reply.status(200).send(afk);
    }
  );

  // User voice preferences (PTT + AFK opt-out)
  app.get(
    '/users/me/voice-preferences',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const prefs = await service.getVoicePreferences(request.user.userId);
      return reply.status(200).send(prefs);
    }
  );

  app.patch(
    '/users/me/voice-preferences',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const body = updateVoicePreferencesSchema.parse(request.body ?? {});
      const prefs = await service.updateVoicePreferences(request.user.userId, body);
      return reply.status(200).send(prefs);
    }
  );

  // Permissions evaluation (accessible via INTERNAL_TOKEN from chat/voice services OR authenticated space member)
  app.get<{ Params: { id: string; userId: string } }>(
    '/spaces/:id/permissions/:userId',
    { preHandler: [authenticateOrInternal] },
    async (request, reply) => {
      const { id, userId } = spaceUserParamSchema.parse(request.params);
      const isInternal = Boolean((request as any).isInternalService);

      if (!isInternal) {
        const caller = await service.resolveEffectivePermissions(id, request.user.userId);
        if (!caller.isMember) {
          throw new ForbiddenError('You are not a member of this space', 'not_a_member');
        }
      }

      const resolved = await service.resolveEffectivePermissions(id, userId);
      return reply.status(200).send({
        userId,
        spaceId: id,
        isMember: resolved.isMember,
        isOwner: resolved.isOwner,
        permissions: resolved.permissions.toString(),
      });
    }
  );

  app.get<{ Params: { id: string; chId: string; userId: string } }>(
    '/spaces/:id/channels/:chId/permissions/:userId',
    { preHandler: [authenticateOrInternal] },
    async (request, reply) => {
      const { id, chId, userId } = spaceChannelUserParamSchema.parse(request.params);
      const isInternal = Boolean((request as any).isInternalService);

      if (!isInternal) {
        const caller = await service.resolveEffectivePermissions(id, request.user.userId);
        if (!caller.isMember) {
          throw new ForbiddenError('You are not a member of this space', 'not_a_member');
        }
      }

      const resolved = await service.resolveEffectivePermissions(id, userId, chId);
      return reply.status(200).send({
        userId,
        spaceId: id,
        channelId: chId,
        isMember: resolved.isMember,
        isOwner: resolved.isOwner,
        permissions: resolved.permissions.toString(),
      });
    }
  );

  // Internal aggregate platform stats (no PII)
  app.get('/internal/analytics/spaces', { preHandler: [authenticateOrInternal] }, async (request, reply) => {
    if (!(request as any).isInternalService) {
      throw new ForbiddenError('Internal token required', 'forbidden');
    }
    const rawSince = (request.query as { since?: string })?.since;
    const since = rawSince ? new Date(rawSince) : undefined;
    const stats = await service.getPlatformSpacesStats(
      since && !Number.isNaN(since.getTime()) ? since : undefined
    );
    return reply.status(200).send(stats);
  });

  // Space & Channel Mutes
  app.post<{ Params: { id: string } }>(
    '/spaces/:id/mutes/space',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const body = muteBodySchema.parse(request.body ?? {});
      await service.setSpaceMute(id, request.user.userId, body.duration);
      return reply.status(204).send();
    }
  );

  app.post<{ Params: { id: string; chId: string } }>(
    '/spaces/:id/channels/:chId/mutes',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, chId } = spaceChannelParamSchema.parse(request.params);
      const body = muteBodySchema.parse(request.body ?? {});
      await service.setChannelMute(id, chId, request.user.userId, body.duration);
      return reply.status(204).send();
    }
  );

  app.get<{ Params: { id: string } }>(
    '/spaces/:id/mutes',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const res = await service.getMutes(id, request.user.userId);
      return reply.status(200).send(res);
    }
  );

  // Per-channel unread counts + mention flags for the authenticated user
  app.get<{ Params: { id: string } }>(
    '/spaces/:id/unread',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const unread = await service.getSpaceUnread(id, request.user.userId);
      return reply.status(200).send(unread);
    }
  );

  // Internal mute check for chat-service notification suppression
  app.get<{ Params: { id: string; userId: string }; Querystring: { channelId?: string } }>(
    '/internal/spaces/:id/mutes/:userId',
    { preHandler: [authenticateOrInternal] },
    async (request, reply) => {
      if (!(request as any).isInternalService) {
        throw new ForbiddenError('Internal token required', 'forbidden');
      }
      const { id, userId } = spaceUserParamSchema.parse(request.params);
      const channelId = request.query?.channelId;
      const status = await service.checkMuteStatus(id, userId, channelId);
      return reply.status(200).send(status);
    }
  );

  // Internal role & @everyone mention resolution for chat-service
  app.post<{ Params: { id: string } }>(
    '/internal/spaces/:id/resolve-mentions',
    { preHandler: [authenticateOrInternal] },
    async (request, reply) => {
      if (!(request as any).isInternalService) {
        throw new ForbiddenError('Internal token required', 'forbidden');
      }
      const { id } = spaceIdParamSchema.parse(request.params);
      const body = resolveMentionsSchema.parse(request.body ?? {});
      const res = await service.resolveMentions(id, body);
      return reply.status(200).send(res);
    }
  );

  // Welcome screen config (SPACES-2)
  app.patch<{ Params: { id: string } }>(
    '/spaces/:id/welcome',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const body = welcomeScreenSchema.parse(request.body ?? {});
      const welcomeScreen = await service.updateWelcomeScreen(id, request.user.userId, body);
      return reply.status(200).send({ welcomeScreen });
    }
  );

  app.get<{ Params: { id: string } }>(
    '/spaces/:id/welcome',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const data = await service.getWelcomeScreen(id, request.user.userId);
      return reply.status(200).send(data);
    }
  );

  // Internal channel metadata (kind, slowModeSeconds) for chat-service
  app.get<{ Params: { id: string; chId: string } }>(
    '/internal/spaces/:id/channels/:chId',
    { preHandler: [authenticateOrInternal] },
    async (request, reply) => {
      if (!(request as any).isInternalService) {
        throw new ForbiddenError('Internal token required', 'forbidden');
      }
      const { id, chId } = spaceChannelParamSchema.parse(request.params);
      const meta = await service.getChannelMeta(id, chId);
      return reply.status(200).send(meta);
    }
  );

  app.get<{ Params: { chId: string } }>(
    '/internal/channels/:chId',
    { preHandler: [authenticateOrInternal] },
    async (request, reply) => {
      if (!(request as any).isInternalService) {
        throw new ForbiddenError('Internal token required', 'forbidden');
      }
      const chId = z.string().regex(/^[0-9a-fA-F]{24}$/).parse(request.params.chId);
      const meta = await service.getChannelMetaByIdInternal(chId);
      return reply.status(200).send(meta);
    }
  );

  // Internal member ID list for chat-service E2E key checks on text channels
  app.get<{ Params: { id: string } }>(
    '/internal/spaces/:id/member-ids',
    { preHandler: [authenticateOrInternal] },
    async (request, reply) => {
      if (!(request as any).isInternalService) {
        throw new ForbiddenError('Internal token required', 'forbidden');
      }
      const { id } = spaceIdParamSchema.parse(request.params);
      const result = await service.getSpaceMemberIdsInternal(id);
      return reply.status(200).send(result);
    }
  );

  // Internal AFK config for voice-service monitor
  app.get<{ Params: { id: string } }>(
    '/internal/spaces/:id/afk',
    { preHandler: [authenticateOrInternal] },
    async (request, reply) => {
      if (!(request as any).isInternalService) {
        throw new ForbiddenError('Internal token required', 'forbidden');
      }
      const { id } = spaceIdParamSchema.parse(request.params);
      const cfg = await service.getAfkConfigInternal(id);
      return reply.status(200).send(cfg);
    }
  );

  // Internal user voice preferences for voice-service AFK monitor
  app.get<{ Params: { userId: string } }>(
    '/internal/users/:userId/voice-preferences',
    { preHandler: [authenticateOrInternal] },
    async (request, reply) => {
      if (!(request as any).isInternalService) {
        throw new ForbiddenError('Internal token required', 'forbidden');
      }
      const { userId } = singleUserIdParamSchema.parse(request.params);
      const prefs = await service.getVoicePreferences(userId);
      return reply.status(200).send(prefs);
    }
  );

  // SPACES-4: Join requests (private & public auto-join)
  app.post<{ Params: { id: string } }>(
    '/spaces/:id/request-join',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const result = await service.requestJoinSpace(id, request.user.userId);
      return reply.status(result.status === 'pending' ? 201 : 200).send(result);
    }
  );

  app.get<{ Params: { id: string } }>(
    '/spaces/:id/join-requests',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const query = joinRequestsQuerySchema.parse(request.query ?? {});
      const list = await service.listJoinRequests(id, request.user.userId, query);
      return reply.status(200).send(list);
    }
  );

  app.post<{ Params: { id: string; requestId: string } }>(
    '/spaces/:id/join-requests/:requestId/approve',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, requestId } = spaceRequestParamSchema.parse(request.params);
      const res = await service.approveJoinRequest(id, requestId, request.user.userId);
      return reply.status(200).send(res);
    }
  );

  app.post<{ Params: { id: string; requestId: string } }>(
    '/spaces/:id/join-requests/:requestId/reject',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, requestId } = spaceRequestParamSchema.parse(request.params);
      const body = rejectJoinRequestSchema.parse(request.body ?? {});
      const res = await service.rejectJoinRequest(id, requestId, request.user.userId, body.reason);
      return reply.status(200).send(res);
    }
  );

  // SPACES-4: Audit Log
  app.get<{ Params: { id: string } }>(
    '/spaces/:id/audit-log',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const query = auditLogQuerySchema.parse(request.query ?? {});
      const log = await service.getAuditLog(id, request.user.userId, query);
      return reply.status(200).send(log);
    }
  );

  // SPACES-4: Owner Analytics
  app.get<{ Params: { id: string } }>(
    '/spaces/:id/analytics',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const query = spaceAnalyticsQuerySchema.parse(request.query ?? {});
      const analytics = await service.getSpaceAnalytics(id, request.user.userId, query.period);
      return reply.status(200).send(analytics);
    }
  );

  // SPACES-4: Bulk member roles
  app.post<{ Params: { id: string } }>(
    '/spaces/:id/members/bulk-roles',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const body = bulkMemberRolesSchema.parse(request.body ?? {});
      await service.bulkUpdateMemberRoles(id, request.user.userId, body);
      return reply.status(204).send();
    }
  );

  // SPACES-4: Custom emojis
  app.post<{ Params: { id: string } }>(
    '/spaces/:id/emojis/upload-url',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const body = emojiUploadUrlSchema.parse(request.body ?? {});
      const slot = await service.createEmojiUploadUrl(id, request.user.userId, body);
      return reply.status(200).send(slot);
    }
  );

  app.post<{ Params: { id: string } }>(
    '/spaces/:id/emojis/confirm',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const body = emojiConfirmSchema.parse(request.body ?? {});
      const emoji = await service.confirmEmojiUpload(id, request.user.userId, body);
      return reply.status(201).send({ emoji });
    }
  );

  app.post<{ Params: { id: string; emojiId: string } }>(
    '/spaces/:id/emojis/:emojiId/delete',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, emojiId } = spaceEmojiParamSchema.parse(request.params);
      await service.deleteEmoji(id, request.user.userId, emojiId);
      return reply.status(204).send();
    }
  );

  app.delete<{ Params: { id: string; emojiId: string } }>(
    '/spaces/:id/emojis/:emojiId',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id, emojiId } = spaceEmojiParamSchema.parse(request.params);
      await service.deleteEmoji(id, request.user.userId, emojiId);
      return reply.status(204).send();
    }
  );

  app.get<{ Params: { id: string } }>(
    '/spaces/:id/emojis',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const emojis = await service.listEmojis(id, request.user.userId);
      return reply.status(200).send({ emojis });
    }
  );

  app.post<{ Params: { id: string } }>(
    '/spaces/:id/assets/upload-url',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const body = spaceAssetUploadUrlSchema.parse(request.body ?? {});
      const slot = await service.createSpaceAssetUploadUrl(id, request.user.userId, body);
      return reply.status(200).send(slot);
    }
  );

  // Internal role assignment for verified bot-gateway (MANAGE_ROLES enforced by bot-gateway)
  const internalRoleAddParamSchema = z.object({
    id: spaceIdParamSchema.shape.id,
    userId: singleUserIdParamSchema.shape.userId,
    roleId: spaceRoleParamSchema.shape.roleId,
  });

  app.put<{ Params: { id: string; userId: string; roleId: string } }>(
    '/internal/spaces/:id/members/:userId/roles/:roleId',
    { preHandler: [authenticateOrInternal] },
    async (request, reply) => {
      if (!(request as any).isInternalService) {
        throw new ForbiddenError('Internal token required', 'forbidden');
      }
      const { id, userId, roleId } = internalRoleAddParamSchema.parse(request.params);
      const body = z.object({ actorId: z.string().min(1).optional() }).parse(request.body ?? {});
      const member = await service.addMemberRoleInternal(
        id,
        userId,
        roleId,
        body.actorId || 'bot'
      );
      return reply.status(200).send({ member });
    }
  );

  app.delete<{ Params: { id: string; userId: string; roleId: string } }>(
    '/internal/spaces/:id/members/:userId/roles/:roleId',
    { preHandler: [authenticateOrInternal] },
    async (request, reply) => {
      if (!(request as any).isInternalService) {
        throw new ForbiddenError('Internal token required', 'forbidden');
      }
      const { id, userId, roleId } = internalRoleAddParamSchema.parse(request.params);
      const body = z.object({ actorId: z.string().min(1).optional() }).parse(request.body ?? {});
      const member = await service.removeMemberRoleInternal(
        id,
        userId,
        roleId,
        body.actorId || 'bot'
      );
      return reply.status(200).send({ member });
    }
  );

  app.put<{ Params: { id: string; userId: string } }>(
    '/internal/spaces/:id/bans/:userId',
    { preHandler: [authenticateOrInternal] },
    async (request, reply) => {
      if (!(request as any).isInternalService) {
        throw new ForbiddenError('Internal token required', 'forbidden');
      }
      const { id, userId } = spaceUserParamSchema.parse(request.params);
      const body = z
        .object({
          actorId: z.string().min(1).optional(),
          reason: z.string().max(500).nullable().optional(),
        })
        .parse(request.body ?? {});
      await service.banMemberInternal(id, userId, body.actorId || 'bot', body.reason ?? null);
      return reply.status(200).send({ banned: true, userId });
    }
  );

  app.delete<{ Params: { id: string; userId: string } }>(
    '/internal/spaces/:id/bans/:userId',
    { preHandler: [authenticateOrInternal] },
    async (request, reply) => {
      if (!(request as any).isInternalService) {
        throw new ForbiddenError('Internal token required', 'forbidden');
      }
      const { id, userId } = spaceUserParamSchema.parse(request.params);
      const body = z.object({ actorId: z.string().min(1).optional() }).parse(request.body ?? {});
      await service.unbanMemberInternal(id, userId, body.actorId || 'bot');
      return reply.status(204).send();
    }
  );

  app.delete<{ Params: { id: string; userId: string } }>(
    '/internal/spaces/:id/members/:userId',
    { preHandler: [authenticateOrInternal] },
    async (request, reply) => {
      if (!(request as any).isInternalService) {
        throw new ForbiddenError('Internal token required', 'forbidden');
      }
      const { id, userId } = spaceUserParamSchema.parse(request.params);
      const body = z
        .object({
          actorId: z.string().min(1).optional(),
          reason: z.string().max(500).nullable().optional(),
        })
        .parse(request.body ?? {});
      await service.kickMemberInternal(id, userId, body.actorId || 'bot', body.reason ?? null);
      return reply.status(204).send();
    }
  );

  app.patch<{ Params: { id: string; userId: string } }>(
    '/internal/spaces/:id/members/:userId',
    { preHandler: [authenticateOrInternal] },
    async (request, reply) => {
      if (!(request as any).isInternalService) {
        throw new ForbiddenError('Internal token required', 'forbidden');
      }
      const { id, userId } = spaceUserParamSchema.parse(request.params);
      const body = z
        .object({
          actorId: z.string().min(1).optional(),
          communication_disabled_until: z.string().nullable(),
          reason: z.string().max(500).nullable().optional(),
        })
        .parse(request.body ?? {});
      const member = await service.timeoutMemberInternal(
        id,
        userId,
        body.actorId || 'bot',
        body.communication_disabled_until,
        body.reason ?? null
      );
      return reply.status(200).send({ member });
    }
  );

  app.get<{ Params: { id: string } }>(
    '/internal/spaces/:id/emojis',
    { preHandler: [authenticateOrInternal] },
    async (request, reply) => {
      if (!(request as any).isInternalService) {
        throw new ForbiddenError('Internal token required', 'forbidden');
      }
      const { id } = spaceIdParamSchema.parse(request.params);
      const emojis = await service.listEmojisInternal(id);
      return reply.status(200).send({ emojis });
    }
  );

  app.get<{ Params: { id: string } }>(
    '/spaces/:id/bots',
    { preHandler: [authenticateRequest] },
    async (request, reply) => {
      const { id } = spaceIdParamSchema.parse(request.params);
      const res = await service.listInstalledBots(id, request.user.userId);
      return reply.status(200).send(res);
    }
  );

  app.post<{ Params: { id: string } }>(
    '/internal/spaces/:id/bots',
    { preHandler: [authenticateOrInternal] },
    async (request, reply) => {
      if (!(request as any).isInternalService) {
        throw new ForbiddenError('Internal token required', 'forbidden');
      }
      const { id } = spaceIdParamSchema.parse(request.params);
      const body = z
        .object({
          botId: z.string().min(1),
          name: z.string().min(1),
          avatarUrl: z.string().nullable().optional(),
          permissions: z.string().default('0'),
          addedBy: z.string().min(1),
        })
        .parse(request.body ?? {});
      const result = await service.installBotInternal(id, body);
      return reply.status(201).send(result);
    }
  );

  app.post(
    '/internal/spaces/check-user-membership',
    { preHandler: [authenticateOrInternal] },
    async (request, reply) => {
      if (!(request as any).isInternalService) {
        throw new ForbiddenError('Internal token required', 'forbidden');
      }
      const body = z
        .object({
          userId: z.string().min(1),
          spaceIds: z.array(z.string().min(1)).max(500),
        })
        .parse(request.body ?? {});
      const result = await service.checkUserInSpacesInternal(body.userId, body.spaceIds);
      return reply.status(200).send(result);
    }
  );
};
