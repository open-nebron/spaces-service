import { z } from 'zod';

const CONTROL_CHARS_REGEX = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

export function sanitizeText(val: string): string {
  return val.replace(CONTROL_CHARS_REGEX, '').trim();
}

export function isValidUserId(id: string): boolean {
  if (typeof id !== 'string') return false;
  return (
    /^[0-9a-fA-F]{24}$/.test(id) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
  );
}

export const spaceIdParamSchema = z.object({
  id: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid space ID format'),
});

export const spaceUserParamSchema = z.object({
  id: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid space ID format'),
  userId: z.string().refine(isValidUserId, 'Invalid user ID format'),
});

export const spaceRoleParamSchema = z.object({
  id: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid space ID format'),
  roleId: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid role ID format'),
});

export const spaceChannelParamSchema = z.object({
  id: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid space ID format'),
  chId: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid channel ID format'),
});

export const spaceChannelUserParamSchema = z.object({
  id: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid space ID format'),
  chId: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid channel ID format'),
  userId: z.string().refine(isValidUserId, 'Invalid user ID format'),
});

export const spaceCategoryParamSchema = z.object({
  id: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid space ID format'),
  catId: z.string().refine(
    (v) => v === 'uncategorized' || /^[0-9a-fA-F]{24}$/.test(v),
    'Invalid category ID format'
  ),
});

export const createSpaceSchema = z.object({
  name: z
    .string()
    .transform(sanitizeText)
    .refine((v) => v.length >= 2 && v.length <= 100, {
      message: 'Space name must be between 2 and 100 characters',
    }),
  description: z
    .string()
    .transform(sanitizeText)
    .refine((v) => v.length <= 500, {
      message: 'Description cannot exceed 500 characters',
    })
    .nullable()
    .optional(),
});

export const editSpaceSchema = z
  .object({
    name: z
      .string()
      .transform(sanitizeText)
      .refine((v) => v.length >= 2 && v.length <= 100, {
        message: 'Space name must be between 2 and 100 characters',
      })
      .optional(),
    description: z
      .string()
      .transform(sanitizeText)
      .refine((v) => v.length <= 500, {
        message: 'Description cannot exceed 500 characters',
      })
      .nullable()
      .optional(),
    iconKey: z.string().max(256).nullable().optional(),
    bannerKey: z.string().max(256).nullable().optional(),
  })
  .refine(
    (d) =>
      d.name !== undefined ||
      d.description !== undefined ||
      d.iconKey !== undefined ||
      d.bannerKey !== undefined,
    { message: 'At least one field must be provided' }
  );

export const createInviteSchema = z.object({
  maxUses: z.number().int().min(1).max(1000).nullable().optional(),
  expiresInHours: z.number().int().min(1).max(720).nullable().optional(),
});

export const banUserSchema = z.object({
  userId: z.string().refine(isValidUserId, 'Invalid user ID format'),
  reason: z
    .string()
    .transform(sanitizeText)
    .refine((v) => v.length <= 500, 'Ban reason cannot exceed 500 characters')
    .nullable()
    .optional(),
});

export const membersQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z.string().max(512).optional(),
});

export const muteBodySchema = z.object({
  duration: z.enum(['hour', '8hours', 'week', 'forever']).nullable(),
});

export const updateNicknameSchema = z.object({
  nickname: z
    .union([
      z
        .string()
        .transform(sanitizeText)
        .refine((v) => v.length >= 1 && v.length <= 32, {
          message: 'Nickname must be between 1 and 32 characters',
        }),
      z.null(),
    ]),
});

export const resolveMentionsSchema = z.object({
  body: z.string().max(10000),
  channelId: z.string().regex(/^[0-9a-fA-F]{24}$/).optional(),
  includeEveryone: z.boolean().optional().default(false),
});

const bigintStringSchema = z
  .union([z.string(), z.number()])
  .transform((val) => String(val).trim())
  .refine((val) => /^\d+$/.test(val), 'Permissions must be a non-negative integer string');

export const createRoleSchema = z.object({
  name: z
    .string()
    .transform(sanitizeText)
    .refine((v) => v.length >= 1 && v.length <= 50, {
      message: 'Role name must be 1-50 characters',
    }),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, 'Color must be hex #RRGGBB')
    .nullable()
    .optional(),
  permissions: bigintStringSchema.optional().default('0'),
  position: z.number().int().min(1).max(1000).optional(),
});

export const editRoleSchema = z.object({
  name: z
    .string()
    .transform(sanitizeText)
    .refine((v) => v.length >= 1 && v.length <= 50, {
      message: 'Role name must be 1-50 characters',
    })
    .optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, 'Color must be hex #RRGGBB')
    .nullable()
    .optional(),
  permissions: bigintStringSchema.optional(),
  position: z.number().int().min(1).max(1000).optional(),
});

export const assignMemberRolesSchema = z
  .object({
    roleIds: z.array(z.string().regex(/^[0-9a-fA-F]{24}$/)).optional(),
    roles: z.array(z.string().regex(/^[0-9a-fA-F]{24}$/)).optional(),
  })
  .refine((d) => d.roleIds !== undefined || d.roles !== undefined, {
    message: 'roleIds or roles array is required',
  });

export const channelOverrideSchema = z.object({
  targetType: z.enum(['role', 'member']),
  targetId: z.string().min(1),
  allow: bigintStringSchema.default('0'),
  deny: bigintStringSchema.default('0'),
});

export const createChannelSchema = z.object({
  name: z
    .string()
    .transform(sanitizeText)
    .refine((v) => v.length >= 1 && v.length <= 100, {
      message: 'Channel name must be 1-100 characters',
    }),
  kind: z.enum(['text', 'voice', 'announcement', 'forum']),
  categoryId: z.string().regex(/^[0-9a-fA-F]{24}$/).nullable().optional(),
  topic: z
    .string()
    .transform(sanitizeText)
    .refine((v) => v.length <= 500, 'Topic cannot exceed 500 characters')
    .nullable()
    .optional(),
  position: z.number().int().min(0).max(1000).optional(),
  slowModeSeconds: z.number().int().min(0).max(21600).optional(),
  permissionOverrides: z.array(channelOverrideSchema).max(100).optional(),
});

export const editChannelSchema = z.object({
  name: z
    .string()
    .transform(sanitizeText)
    .refine((v) => v.length >= 1 && v.length <= 100, {
      message: 'Channel name must be 1-100 characters',
    })
    .optional(),
  topic: z
    .string()
    .transform(sanitizeText)
    .refine((v) => v.length <= 500, 'Topic cannot exceed 500 characters')
    .nullable()
    .optional(),
  categoryId: z.string().regex(/^[0-9a-fA-F]{24}$/).nullable().optional(),
  position: z.number().int().min(0).max(1000).optional(),
  slowModeSeconds: z.number().int().min(0).max(21600).optional(),
  permissionOverrides: z.array(channelOverrideSchema).max(100).optional(),
});

export const welcomeScreenSchema = z.object({
  enabled: z.boolean(),
  title: z
    .string()
    .transform(sanitizeText)
    .refine((v) => v.length <= 120, 'Welcome title max 120 characters')
    .optional()
    .default(''),
  description: z
    .string()
    .transform(sanitizeText)
    .refine((v) => v.length <= 1000, 'Welcome description max 1000 characters')
    .optional()
    .default(''),
  channels: z.array(z.string().regex(/^[0-9a-fA-F]{24}$/)).max(20).optional().default([]),
  questions: z
    .array(
      z
        .string()
        .transform(sanitizeText)
        .refine((v) => v.length >= 1 && v.length <= 200, 'Question must be 1-200 characters')
    )
    .max(10)
    .optional()
    .default([]),
});

export const reorderSchema = z.object({
  order: z.array(z.string().regex(/^[0-9a-fA-F]{24}$/)).min(1).max(200),
});

export const createCategorySchema = z.object({
  name: z
    .string()
    .transform(sanitizeText)
    .refine((v) => v.length >= 1 && v.length <= 100, 'Category name must be 1-100 characters'),
  position: z.number().int().min(0).max(1000).optional(),
});

export const editCategorySchema = z.object({
  name: z
    .string()
    .transform(sanitizeText)
    .refine((v) => v.length >= 1 && v.length <= 100, 'Category name must be 1-100 characters')
    .optional(),
  position: z.number().int().min(0).max(1000).optional(),
});

export const updateAfkSchema = z.object({
  channelId: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid channel ID format').nullable(),
  timeoutSeconds: z.number().int().min(60).max(3600).optional().default(300),
});

export const moderateVoiceParticipantSchema = z
  .object({
    serverMuted: z.boolean().optional(),
    serverDeafened: z.boolean().optional(),
  })
  .refine(
    (d) => d.serverMuted !== undefined || d.serverDeafened !== undefined,
    'Provide serverMuted or serverDeafened'
  );

export const updateVoicePreferencesSchema = z
  .object({
    pushToTalk: z.boolean().optional(),
    pttKey: z.string().trim().min(1).max(32).optional(),
    afkAutoMove: z.boolean().optional(),
  })
  .refine(
    (d) => d.pushToTalk !== undefined || d.pttKey !== undefined || d.afkAutoMove !== undefined,
    'At least one preference field is required'
  );

export const singleUserIdParamSchema = z.object({
  userId: z.string().refine(isValidUserId, 'Invalid user ID format'),
});
