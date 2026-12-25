import type { Redis } from 'ioredis';

export interface SpacePlatformConfig {
  spaces: {
    maxUsersPerSpace: number;
    maxSpacesPerUser: number;
    maxChannelsPerSpace: number;
    maxRolesPerSpace: number;
    maxCustomEmojisPerSpace: number;
    maxAssetUploadMb: number;
  };
  platform: {
    maintenanceMode: boolean;
    maintenanceMessage: string;
    openCommunitiesEnabled: boolean;
  };
}

const DEFAULTS: SpacePlatformConfig = {
  spaces: {
    maxUsersPerSpace: 10_000,
    maxSpacesPerUser: 25,
    maxChannelsPerSpace: 100,
    maxRolesPerSpace: 50,
    maxCustomEmojisPerSpace: 50,
    maxAssetUploadMb: 5,
  },
  platform: {
    maintenanceMode: false,
    maintenanceMessage: '',
    openCommunitiesEnabled: true,
  },
};

let cache: { expiresAt: number; value: SpacePlatformConfig } | null = null;

export async function getSpacePlatformConfig(redis?: Redis | null): Promise<SpacePlatformConfig> {
  const now = Date.now();
  if (cache && now < cache.expiresAt) return cache.value;

  let value = DEFAULTS;
  if (redis) {
    try {
      const raw = await redis.get('platform:config');
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<SpacePlatformConfig>;
        value = {
          spaces: { ...DEFAULTS.spaces, ...(parsed.spaces || {}) },
          platform: { ...DEFAULTS.platform, ...(parsed.platform || {}) },
        };
      }
    } catch {
      // Fail open to defaults
    }
  }
  cache = { expiresAt: now + 10_000, value };
  return value;
}
