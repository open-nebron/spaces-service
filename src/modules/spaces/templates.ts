import {
  PermissionBits,
  DEFAULT_EVERYONE_PERMISSIONS,
} from '@nebron/permissions';

export type SpaceTemplateId = 'gaming' | 'community' | 'study' | 'team';

export interface TemplateRoleSpec {
  name: string;
  color: string;
  position: number;
  permissions: bigint;
}

export interface TemplateChannelSpec {
  name: string;
  kind: 'text' | 'voice' | 'announcement' | 'forum';
  category: 'Text Channels' | 'Voice Channels';
  topic?: string;
}

export interface SpaceTemplateDefinition {
  id: SpaceTemplateId;
  label: string;
  description: string;
  defaultCategory: string;
  roles: TemplateRoleSpec[];
  channels: TemplateChannelSpec[];
}

const MODERATOR_PERMS =
  DEFAULT_EVERYONE_PERMISSIONS |
  PermissionBits.MANAGE_MESSAGES |
  PermissionBits.KICK_MEMBERS |
  PermissionBits.MUTE_MEMBERS |
  PermissionBits.DEAFEN_MEMBERS |
  PermissionBits.MANAGE_NICKNAMES;

const ADMIN_PERMS = MODERATOR_PERMS | PermissionBits.MANAGE_CHANNELS | PermissionBits.MANAGE_ROLES | PermissionBits.BAN_MEMBERS;

export const SPACE_TEMPLATES: Record<SpaceTemplateId, SpaceTemplateDefinition> = {
  gaming: {
    id: 'gaming',
    label: 'Gaming Squad',
    description: 'Channels for squad comms, game clips, announcements, and multiple voice lobbies.',
    defaultCategory: 'gaming',
    roles: [
      { name: 'moderator', color: '#3b82f6', position: 1, permissions: MODERATOR_PERMS },
      { name: 'admin', color: '#ef4444', position: 2, permissions: ADMIN_PERMS },
    ],
    channels: [
      { name: 'general', kind: 'text', category: 'Text Channels', topic: 'Lobby chat and team-ups' },
      { name: 'announcements', kind: 'announcement', category: 'Text Channels', topic: 'Patch notes & events' },
      { name: 'clips', kind: 'text', category: 'Text Channels', topic: 'Best highlights and replays' },
      { name: 'memes', kind: 'text', category: 'Text Channels', topic: 'Off-topic laughs' },
      { name: 'General', kind: 'voice', category: 'Voice Channels' },
      { name: 'Gaming 1', kind: 'voice', category: 'Voice Channels' },
      { name: 'Gaming 2', kind: 'voice', category: 'Voice Channels' },
    ],
  },
  community: {
    id: 'community',
    label: 'Community Hub',
    description: 'Welcoming server with introductions, announcements, casual hangouts, and contributor tiers.',
    defaultCategory: 'community',
    roles: [
      { name: 'contributor', color: '#10b981', position: 1, permissions: DEFAULT_EVERYONE_PERMISSIONS | PermissionBits.EMBED_LINKS | PermissionBits.ATTACH_FILES },
      { name: 'moderator', color: '#8b5cf6', position: 2, permissions: MODERATOR_PERMS },
    ],
    channels: [
      { name: 'general', kind: 'text', category: 'Text Channels', topic: 'Community conversation' },
      { name: 'introductions', kind: 'text', category: 'Text Channels', topic: 'Say hello to everyone' },
      { name: 'announcements', kind: 'announcement', category: 'Text Channels', topic: 'Community updates' },
      { name: 'random', kind: 'text', category: 'Text Channels', topic: 'Anything and everything' },
      { name: 'Community', kind: 'voice', category: 'Voice Channels' },
    ],
  },
  study: {
    id: 'study',
    label: 'Study Group',
    description: 'Focused space for sharing resources, Q&A discussions, mentors, and quiet voice sessions.',
    defaultCategory: 'study',
    roles: [
      { name: 'mentor', color: '#f59e0b', position: 1, permissions: MODERATOR_PERMS | PermissionBits.MENTION_EVERYONE },
    ],
    channels: [
      { name: 'general', kind: 'text', category: 'Text Channels', topic: 'Daily check-ins and goals' },
      { name: 'resources', kind: 'text', category: 'Text Channels', topic: 'Guides, notes, and references' },
      { name: 'questions', kind: 'text', category: 'Text Channels', topic: 'Ask anything — help each other grow' },
      { name: 'Study', kind: 'voice', category: 'Voice Channels' },
    ],
  },
  team: {
    id: 'team',
    label: 'Project Team',
    description: 'Structured workspace for announcements, daily standups, team leads, and voice syncs.',
    defaultCategory: 'team',
    roles: [
      { name: 'lead', color: '#06b6d4', position: 1, permissions: ADMIN_PERMS },
    ],
    channels: [
      { name: 'general', kind: 'text', category: 'Text Channels', topic: 'Team coordination' },
      { name: 'announcements', kind: 'announcement', category: 'Text Channels', topic: 'Releases & milestones' },
      { name: 'standup', kind: 'text', category: 'Text Channels', topic: 'Async daily updates' },
      { name: 'Team', kind: 'voice', category: 'Voice Channels' },
    ],
  },
};
