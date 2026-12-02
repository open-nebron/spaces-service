import type { Db } from 'mongodb';
import { env } from '../config/env.js';
import {
  getAuditLogCollection,
  getChannelsCollection,
  getDailyStatsCollection,
  getMembersCollection,
  getSpacesCollection,
} from '../db/mongo.js';

export interface SpaceChatAnalyticsResponse {
  totalMessages: number;
  perChannel: Array<{ channelId: string; count: number; uniqueAuthors: number }>;
  reactionsCount: number;
  hourlyCounts: number[];
}

export async function fetchSpaceChatAnalytics(
  spaceId: string,
  sinceIso: string,
  untilIso: string,
  chatUrl: string = env.CHAT_URL,
  internalToken: string = env.INTERNAL_TOKEN
): Promise<SpaceChatAnalyticsResponse | null> {
  try {
    const base = chatUrl.replace(/\/$/, '');
    const res = await fetch(
      `${base}/internal/analytics/spaces/${encodeURIComponent(spaceId)}/messages?since=${encodeURIComponent(
        sinceIso
      )}&until=${encodeURIComponent(untilIso)}`,
      {
        headers: { 'x-internal-token': internalToken },
        signal: AbortSignal.timeout(4000),
      }
    );
    if (!res.ok) return null;
    return (await res.json()) as SpaceChatAnalyticsResponse;
  } catch {
    return null;
  }
}

/**
 * Populates or refreshes daily metrics in `space_daily_stats` for the given YYYY-MM-DD UTC date.
 */
export async function runSpaceDailyStatsJob(
  db: Db,
  opts?: { dateStr?: string; chatUrl?: string; internalToken?: string }
): Promise<{ processedSpaces: number; date: string }> {
  const targetDate = opts?.dateStr ? new Date(`${opts.dateStr}T00:00:00.000Z`) : new Date();
  const dateStr = targetDate.toISOString().slice(0, 10);
  const dayStart = new Date(`${dateStr}T00:00:00.000Z`);
  const dayEnd = new Date(dayStart.getTime() + 86_400_000);

  const spacesCol = getSpacesCollection(db);
  const membersCol = getMembersCollection(db);
  const channelsCol = getChannelsCollection(db);
  const auditCol = getAuditLogCollection(db);
  const statsCol = getDailyStatsCollection(db);

  const spaces = await spacesCol.find({}).project({ _id: 1, memberCount: 1 }).toArray();
  let processedSpaces = 0;

  for (const sp of spaces) {
    const spaceId = sp._id.toString();

    const [newJoins, leaves, channelDocs, chatStats] = await Promise.all([
      membersCol.countDocuments({ spaceId, joinedAt: { $gte: dayStart, $lt: dayEnd } }),
      auditCol.countDocuments({
        spaceId,
        action: { $in: ['member_left', 'member_kicked', 'member_banned'] },
        createdAt: { $gte: dayStart, $lt: dayEnd },
      }),
      channelsCol.find({ spaceId }).project({ _id: 1, conversationId: 1 }).toArray(),
      fetchSpaceChatAnalytics(
        spaceId,
        dayStart.toISOString(),
        dayEnd.toISOString(),
        opts?.chatUrl,
        opts?.internalToken
      ),
    ]);

    // Map chat conversationId or spaceChannelId back cleanly
    const perChannel = (chatStats?.perChannel ?? []).map((entry) => {
      const matched = channelDocs.find(
        (c) => c._id.toString() === entry.channelId || c.conversationId === entry.channelId
      );
      return {
        channelId: matched ? matched._id.toString() : entry.channelId,
        count: entry.count,
        uniqueAuthors: entry.uniqueAuthors,
      };
    });

    const totalMessages = chatStats?.totalMessages ?? 0;
    const activeMembersEstimate = Math.min(
      sp.memberCount ?? 0,
      new Set(
        perChannel.flatMap((c) => Array.from({ length: c.uniqueAuthors || 0 }, (_, idx) => `${c.channelId}:${idx}`))
      ).size || (newJoins > 0 ? newJoins : 0)
    );

    const existing = await statsCol.findOne({ spaceId, date: dateStr });

    await statsCol.updateOne(
      { spaceId, date: dateStr },
      {
        $set: {
          spaceId,
          date: dateStr,
          members: {
            total: sp.memberCount ?? 0,
            new: newJoins,
            active: Math.max(activeMembersEstimate, existing?.members?.active ?? 0),
          },
          messages: {
            total: totalMessages,
            perChannel,
          },
          voiceMinutes: existing?.voiceMinutes ?? 0,
          reactions: chatStats?.reactionsCount ?? existing?.reactions ?? 0,
          joins: newJoins,
          leaves,
          hourlyActive: chatStats?.hourlyCounts ?? existing?.hourlyActive ?? new Array(24).fill(0),
          updatedAt: new Date(),
        },
      },
      { upsert: true }
    );
    processedSpaces++;
  }

  return { processedSpaces, date: dateStr };
}

export function startSpaceAnalyticsScheduler(
  db: Db,
  opts?: { intervalMs?: number }
): { stop: () => void } {
  const intervalMs = opts?.intervalMs ?? 60 * 60 * 1000; // Hourly rollup refresh + midnight catchup
  const timer = setInterval(() => {
    runSpaceDailyStatsJob(db).catch((err) => {
      console.warn('[SpaceAnalyticsJob] Failed daily stats rollup:', err?.message);
    });
  }, intervalMs);
  timer.unref?.();
  return {
    stop: () => clearInterval(timer),
  };
}
