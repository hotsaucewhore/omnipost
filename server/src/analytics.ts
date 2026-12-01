import {
  createDefaultOverrides,
  DEFAULT_WORKSPACE_ID,
  PLATFORM_SPECS,
  PlatformId,
  PlatformPostMetrics,
  PostKind,
  PublishJob,
} from '../../shared/platforms';

function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 3500
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...init, signal: controller.signal }).finally(() =>
    clearTimeout(timer)
  );
}

function buildMetricsRecord(
  partial: {
    views: number;
    likes: number;
    comments: number;
    shares: number;
    saves: number;
    linkClicks: number;
  },
  syncedIso = new Date().toISOString()
): PlatformPostMetrics {
  const views = Math.max(0, Math.round(partial.views || 0));
  const likes = Math.max(0, Math.round(partial.likes || 0));
  const comments = Math.max(0, Math.round(partial.comments || 0));
  const shares = Math.max(0, Math.round(partial.shares || 0));
  const saves = Math.max(0, Math.round(partial.saves || 0));
  const linkClicks = Math.max(0, Math.round(partial.linkClicks || 0));
  const engagements = likes + comments + shares + saves;
  const engagementRatePct =
    views > 0 ? Number(((engagements / views) * 100).toFixed(1)) : 0;

  return {
    views,
    likes,
    comments,
    shares,
    saves,
    linkClicks,
    engagementRatePct,
    lastSyncedAt: syncedIso,
  };
}

/**
 * Starts every newly published post at an honest 0 baseline (zero synthetic RNG).
 * Real engagement & impression numbers are populated exclusively via live OAuth
 * platform API sync (`refreshPostMetrics`) and attributed Link-in-Bio clicks.
 */
export function generateInitialPostMetrics(_params: {
  jobId: string;
  platformId: PlatformId;
  postKind: PostKind;
  firstCommentPosted?: boolean;
  createdAtIso: string;
}): PlatformPostMetrics {
  return buildMetricsRecord({
    views: 0,
    likes: 0,
    comments: 0,
    shares: 0,
    saves: 0,
    linkClicks: 0,
  });
}

export async function refreshPostMetrics(params: {
  prev: PlatformPostMetrics;
  jobId: string;
  platformId: PlatformId;
  mode: 'sandbox' | 'live';
  externalPostId?: string;
  accessToken?: string;
  firstCommentPosted?: boolean;
}): Promise<PlatformPostMetrics> {
  const { prev, platformId, mode, externalPostId, accessToken } = params;
  const nowIso = new Date().toISOString();

  // Never fabricate synthetic growth; only live posts with real external IDs query upstream APIs
  if (mode !== 'live' || !externalPostId) {
    return {
      ...prev,
      lastSyncedAt: nowIso,
    };
  }

  try {
    // 1. Bluesky public AT Protocol post metrics
    if (platformId === 'bluesky' && externalPostId.startsWith('at://')) {
      const url = `https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts?uris=${encodeURIComponent(
        externalPostId
      )}`;
      const res = await fetchWithTimeout(url);
      if (res.ok) {
        const json: any = await res.json();
        const post = json?.posts?.[0];
        if (post) {
          return buildMetricsRecord(
            {
              views: prev.views,
              likes: Number(post.likeCount ?? prev.likes),
              comments: Number(post.replyCount ?? prev.comments),
              shares:
                Number(post.repostCount ?? 0) + Number(post.quoteCount ?? 0),
              saves: prev.saves,
              linkClicks: prev.linkClicks,
            },
            nowIso
          );
        }
      }
    }

    // 2. YouTube Data API v3 real video statistics (youtube.readonly scope)
    if (
      (platformId === 'youtube_shorts' || platformId === 'youtube_long') &&
      accessToken &&
      !externalPostId.startsWith('seed_')
    ) {
      const url = `https://www.googleapis.com/youtube/v3/videos?part=statistics&id=${encodeURIComponent(
        externalPostId
      )}`;
      const res = await fetchWithTimeout(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (res.ok) {
        const json: any = await res.json();
        const stats = json?.items?.[0]?.statistics;
        if (stats) {
          return buildMetricsRecord(
            {
              views: Number(stats.viewCount ?? prev.views),
              likes: Number(stats.likeCount ?? prev.likes),
              comments: Number(stats.commentCount ?? prev.comments),
              shares: prev.shares,
              saves: Number(stats.favoriteCount ?? prev.saves),
              linkClicks: prev.linkClicks,
            },
            nowIso
          );
        }
      }
    }

    // 3. Instagram Graph API real media counts (instagram_basic + optional insights)
    if (
      platformId === 'instagram_reels' &&
      accessToken &&
      /^\d+$/.test(externalPostId)
    ) {
      const basicUrl = `https://graph.facebook.com/v21.0/${encodeURIComponent(
        externalPostId
      )}?fields=like_count,comments_count&access_token=${encodeURIComponent(
        accessToken
      )}`;
      const basicRes = await fetchWithTimeout(basicUrl);
      let likes = prev.likes;
      let comments = prev.comments;
      let views = prev.views;
      let saves = prev.saves;
      let shares = prev.shares;

      if (basicRes.ok) {
        const basicJson: any = await basicRes.json();
        if (typeof basicJson?.like_count === 'number') {
          likes = basicJson.like_count;
        }
        if (typeof basicJson?.comments_count === 'number') {
          comments = basicJson.comments_count;
        }
      }

      const insUrl = `https://graph.facebook.com/v21.0/${encodeURIComponent(
        externalPostId
      )}/insights?metric=views,saved,shares&access_token=${encodeURIComponent(
        accessToken
      )}`;
      const insRes = await fetchWithTimeout(insUrl).catch(() => null);
      if (insRes && insRes.ok) {
        const insJson: any = await insRes.json();
        for (const item of insJson?.data ?? []) {
          const val = Number(item?.values?.[0]?.value ?? 0);
          if (item?.name === 'views') views = val;
          if (item?.name === 'saved') saves = val;
          if (item?.name === 'shares') shares = val;
        }
      }

      return buildMetricsRecord(
        {
          views,
          likes,
          comments,
          shares,
          saves,
          linkClicks: prev.linkClicks,
        },
        nowIso
      );
    }

    // 4. Facebook Graph API Page Video / Post real counts (pages_read_engagement)
    if (
      platformId === 'facebook_video' &&
      accessToken &&
      !externalPostId.startsWith('seed_')
    ) {
      const fbUrl = `https://graph.facebook.com/v21.0/${encodeURIComponent(
        externalPostId
      )}?fields=views,likes.summary(true),comments.summary(true),shares&access_token=${encodeURIComponent(
        accessToken
      )}`;
      const fbRes = await fetchWithTimeout(fbUrl);
      if (fbRes.ok) {
        const fbJson: any = await fbRes.json();
        return buildMetricsRecord(
          {
            views: Number(fbJson?.views ?? prev.views),
            likes: Number(fbJson?.likes?.summary?.total_count ?? prev.likes),
            comments: Number(
              fbJson?.comments?.summary?.total_count ?? prev.comments
            ),
            shares: Number(fbJson?.shares?.count ?? prev.shares),
            saves: prev.saves,
            linkClicks: prev.linkClicks,
          },
          nowIso
        );
      }
    }

    // 5. X API v2 real public_metrics (tweet.read scope)
    if (platformId === 'x' && accessToken && /^\d+$/.test(externalPostId)) {
      const xUrl = `https://api.x.com/2/tweets/${encodeURIComponent(
        externalPostId
      )}?tweet.fields=public_metrics`;
      const xRes = await fetchWithTimeout(xUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (xRes.ok) {
        const xJson: any = await xRes.json();
        const pm = xJson?.data?.public_metrics;
        if (pm) {
          return buildMetricsRecord(
            {
              views: Number(pm.impression_count ?? prev.views),
              likes: Number(pm.like_count ?? prev.likes),
              comments: Number(pm.reply_count ?? prev.comments),
              shares:
                Number(pm.retweet_count ?? 0) + Number(pm.quote_count ?? 0),
              saves: Number(pm.bookmark_count ?? prev.saves),
              linkClicks: Math.max(
                prev.linkClicks,
                Number(pm.url_link_clicks ?? 0)
              ),
            },
            nowIso
          );
        }
      }
    }

    // 6. Threads API media insights when scope is available
    if (
      platformId === 'threads' &&
      accessToken &&
      /^\d+$/.test(externalPostId)
    ) {
      const thUrl = `https://graph.threads.net/v1.0/${encodeURIComponent(
        externalPostId
      )}/insights?metric=views,likes,replies,reposts,quotes&access_token=${encodeURIComponent(
        accessToken
      )}`;
      const thRes = await fetchWithTimeout(thUrl);
      if (thRes.ok) {
        const thJson: any = await thRes.json();
        let views = prev.views;
        let likes = prev.likes;
        let comments = prev.comments;
        let reposts = 0;
        let quotes = 0;
        for (const item of thJson?.data ?? []) {
          const val = Number(item?.values?.[0]?.value ?? item?.total_value?.value ?? 0);
          if (item?.name === 'views') views = val;
          if (item?.name === 'likes') likes = val;
          if (item?.name === 'replies') comments = val;
          if (item?.name === 'reposts') reposts = val;
          if (item?.name === 'quotes') quotes = val;
        }
        return buildMetricsRecord(
          {
            views,
            likes,
            comments,
            shares: reposts + quotes || prev.shares,
            saves: prev.saves,
            linkClicks: prev.linkClicks,
          },
          nowIso
        );
      }
    }
  } catch {
    // Keep existing verified metrics if upstream API is temporarily unreachable
  }

  return {
    ...prev,
    lastSyncedAt: nowIso,
  };
}

function buildPublishedJobSeed(opts: {
  id: string;
  workspaceId: string;
  daysAgo: number;
  postKind: PostKind;
  title: string;
  caption: string;
  hashtags: string;
  firstComment?: string;
  platforms: PlatformId[];
}): PublishJob {
  const createdAt = new Date(
    Date.now() - opts.daysAgo * 24 * 3600 * 1000
  ).toISOString();
  const overrides = createDefaultOverrides();
  (Object.keys(overrides) as PlatformId[]).forEach((pid) => {
    overrides[pid].enabled = opts.platforms.includes(pid);
  });

  const results: PublishJob['results'] = {};
  for (const pid of opts.platforms) {
    const spec = PLATFORM_SPECS[pid];
    const fcPosted = Boolean(opts.firstComment && spec.supportsFirstComment);
    results[pid] = {
      platformId: pid,
      status: 'published',
      progressPct: 100,
      statusMessage: fcPosted
        ? `Published to ${spec.shortName} (+ 1st comment)`
        : `Published to ${spec.shortName}`,
      mode: 'sandbox',
      externalPostId: `seed_${opts.id}_${pid}`,
      externalUrl: `https://omnipost.sandbox/${pid}/${opts.id}`,
      firstCommentPosted: fcPosted,
      metrics: generateInitialPostMetrics({
        jobId: opts.id,
        platformId: pid,
        postKind: opts.postKind,
        firstCommentPosted: fcPosted,
        createdAtIso: createdAt,
      }),
      updatedAt: createdAt,
    };
  }

  return {
    id: opts.id,
    workspaceId: opts.workspaceId,
    createdAt,
    updatedAt: createdAt,
    lifecycle: 'active',
    postKind: opts.postKind,
    video:
      opts.postKind === 'video'
        ? {
            fileName: 'studio-lighting-breakdown.mp4',
            mimeType: 'video/mp4',
            width: 1080,
            height: 1920,
            durationSec: 48,
            isSamplePreset: true,
          }
        : null,
    photos:
      opts.postKind === 'photo'
        ? [
            {
              id: `${opts.id}_p1`,
              fileName: 'slide-1.jpg',
              mimeType: 'image/jpeg',
              width: 1080,
              height: 1350,
              isSamplePreset: true,
              sampleTint: '#2E3532',
              sampleLabel: '01 · Setup',
            },
            {
              id: `${opts.id}_p2`,
              fileName: 'slide-2.jpg',
              mimeType: 'image/jpeg',
              width: 1080,
              height: 1350,
              isSamplePreset: true,
              sampleTint: '#4A4036',
              sampleLabel: '02 · Key Light',
            },
            {
              id: `${opts.id}_p3`,
              fileName: 'slide-3.jpg',
              mimeType: 'image/jpeg',
              width: 1080,
              height: 1350,
              isSamplePreset: true,
              sampleTint: '#2C3E4C',
              sampleLabel: '03 · Audio Chain',
            },
          ]
        : undefined,
    master: {
      title: opts.title,
      caption: opts.caption,
      hashtags: opts.hashtags,
      firstComment: opts.firstComment,
    },
    overrides,
    results,
  };
}

export function createSeededPublishedJobs(): PublishJob[] {
  return [
    buildPublishedJobSeed({
      id: 'job_seed_ws_default_1',
      workspaceId: DEFAULT_WORKSPACE_ID,
      daysAgo: 2,
      postKind: 'video',
      title: 'Two-light desk setup in 45 seconds',
      caption:
        'Swapped our bulky softbox for a 60W bounce off the side wall — cleaner skin tones and half the desk footprint.',
      hashtags: 'creatorstudio lighting filmmaking',
      firstComment:
        'Full gear list + diagram -> https://studio.example.com/lighting',
      platforms: [
        'instagram_reels',
        'tiktok',
        'youtube_shorts',
        'x',
        'threads',
      ],
    }),
    buildPublishedJobSeed({
      id: 'job_seed_ws_default_2',
      workspaceId: DEFAULT_WORKSPACE_ID,
      daysAgo: 5,
      postKind: 'photo',
      title: '',
      caption:
        'Three small changes we made to our audio chain this month (and the exact EQ settings on slide 3).',
      hashtags: 'audio podcasting behindthescenes',
      firstComment:
        'Download the EQ preset file -> https://studio.example.com/audio-preset',
      platforms: ['instagram_reels', 'linkedin', 'x', 'threads', 'bluesky'],
    }),
    buildPublishedJobSeed({
      id: 'job_seed_ws_default_3',
      workspaceId: DEFAULT_WORKSPACE_ID,
      daysAgo: 12,
      postKind: 'text',
      title: '',
      caption:
        'Cutting 15 minutes of repetitive uploading out of every publish day saved us almost 6 hours last month.',
      hashtags: 'creatorworkflow productivity',
      firstComment:
        'Read our publishing checklist -> https://studio.example.com/checklist',
      platforms: ['x', 'linkedin', 'threads', 'bluesky', 'facebook_video'],
    }),
    buildPublishedJobSeed({
      id: 'job_seed_ws_personal_1',
      workspaceId: 'ws_personal',
      daysAgo: 1.5,
      postKind: 'text',
      title: '',
      caption:
        'Software feels calmer when validation stays quiet until something actually needs your attention.',
      hashtags: 'productdesign buildinpublic',
      firstComment:
        'Longer design notes -> https://notes.example.com/calm-ui',
      platforms: ['x', 'threads', 'bluesky'],
    }),
    buildPublishedJobSeed({
      id: 'job_seed_ws_personal_2',
      workspaceId: 'ws_personal',
      daysAgo: 6,
      postKind: 'photo',
      title: '',
      caption: 'Weekend notebook sketches before writing a line of UI code.',
      hashtags: 'designcraft indiehacker',
      platforms: ['instagram_reels', 'x', 'threads', 'bluesky'],
    }),
  ];
}

function futureSlotIso(daysAhead: number, hour: number, minute: number): string {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  d.setHours(hour, minute, 0, 0);
  return d.toISOString();
}

export function createSeededCalendarPipelineJobs(): PublishJob[] {
  const now = new Date().toISOString();

  const makeScheduledOrDraft = (opts: {
    id: string;
    workspaceId: string;
    lifecycle: 'scheduled' | 'draft';
    scheduledAt?: string;
    postKind: PostKind;
    title: string;
    caption: string;
    hashtags: string;
    firstComment?: string;
    platforms: PlatformId[];
    approval?: PublishJob['approval'];
  }): PublishJob => {
    const overrides = createDefaultOverrides();
    (Object.keys(overrides) as PlatformId[]).forEach((pid) => {
      overrides[pid].enabled = opts.platforms.includes(pid);
    });
    const results: PublishJob['results'] = {};
    for (const pid of opts.platforms) {
      results[pid] = {
        platformId: pid,
        status: 'queued',
        progressPct: 0,
        statusMessage:
          opts.lifecycle === 'draft' ? 'Saved in draft' : 'Scheduled',
        mode: 'sandbox',
        updatedAt: now,
      };
    }

    return {
      id: opts.id,
      workspaceId: opts.workspaceId,
      createdAt: now,
      updatedAt: now,
      lifecycle: opts.lifecycle,
      scheduledAt: opts.scheduledAt,
      postKind: opts.postKind,
      video:
        opts.postKind === 'video'
          ? {
              fileName: 'q4-studio-tour-cut.mp4',
              mimeType: 'video/mp4',
              width: 1080,
              height: 1920,
              durationSec: 52,
              isSamplePreset: true,
            }
          : null,
      photos:
        opts.postKind === 'photo'
          ? Array.from({ length: 6 }, (_, i) => ({
              id: `${opts.id}_ph_${i + 1}`,
              fileName: `carousel_0${i + 1}.jpg`,
              mimeType: 'image/jpeg',
              width: 1080,
              height: 1350,
              isSamplePreset: true,
              sampleTint: ['#36322E', '#2B3330', '#3B2E2B', '#2C3640'][i % 4],
              sampleLabel: `0${i + 1} · Slide ${i + 1}`,
            }))
          : undefined,
      master: {
        title: opts.title,
        caption: opts.caption,
        hashtags: opts.hashtags,
        firstComment: opts.firstComment,
      },
      overrides,
      results,
      approval: opts.approval,
    };
  };

  return [
    makeScheduledOrDraft({
      id: 'job_seed_sched_1',
      workspaceId: DEFAULT_WORKSPACE_ID,
      lifecycle: 'scheduled',
      scheduledAt: futureSlotIso(1, 9, 30),
      postKind: 'video',
      title: 'Full studio walkthrough & mic test',
      caption:
        'Testing our overhead boom placement vs lav mic in an untreated room.',
      hashtags: 'creatorstudio audio filmmaking',
      firstComment:
        'Raw audio comparison files -> https://studio.example.com/mic-test',
      platforms: ['instagram_reels', 'tiktok', 'youtube_shorts', 'x'],
      approval: {
        shareToken: 'rev_demo_studio_walkthrough',
        status: 'approved',
        reviewerName: 'Maya · Producer',
        updatedAt: now,
        comments: [
          {
            id: 'cmt_seed_1',
            authorName: 'Maya · Producer',
            role: 'client',
            body: 'Audio levels sound super clean — good to go for tomorrow morning!',
            decision: 'approved',
            createdAt: now,
          },
        ],
      },
    }),
    makeScheduledOrDraft({
      id: 'job_seed_sched_2',
      workspaceId: DEFAULT_WORKSPACE_ID,
      lifecycle: 'scheduled',
      scheduledAt: futureSlotIso(3, 12, 15),
      postKind: 'photo',
      title: '',
      caption:
        'Six-frame lighting diagram breakdown from this week’s shoot.',
      hashtags: 'cinematography lighting setup',
      firstComment:
        'Download the PDF lighting plot -> https://studio.example.com/plot',
      platforms: ['instagram_reels', 'linkedin', 'threads', 'bluesky'],
      approval: {
        shareToken: 'rev_demo_lighting_carousel',
        status: 'pending',
        updatedAt: now,
        comments: [],
      },
    }),
    makeScheduledOrDraft({
      id: 'job_seed_sched_3',
      workspaceId: DEFAULT_WORKSPACE_ID,
      lifecycle: 'scheduled',
      scheduledAt: futureSlotIso(6, 18, 0),
      postKind: 'text',
      title: '',
      caption:
        'Batching all next week’s cross-posts on Friday afternoon frees up Monday for actual creative work.',
      hashtags: 'creatorworkflow buildinpublic',
      platforms: ['x', 'linkedin', 'threads', 'bluesky'],
    }),
    makeScheduledOrDraft({
      id: 'job_seed_draft_1',
      workspaceId: DEFAULT_WORKSPACE_ID,
      lifecycle: 'draft',
      postKind: 'text',
      title: '',
      caption:
        'Color grading LUT notes + before/after stills (ready to drop onto an open calendar day).',
      hashtags: 'colorgrading filmmaking',
      firstComment: 'Free LUT pack -> https://studio.example.com/luts',
      platforms: ['x', 'threads', 'bluesky', 'linkedin'],
    }),
    makeScheduledOrDraft({
      id: 'job_seed_personal_sched_1',
      workspaceId: 'ws_personal',
      lifecycle: 'scheduled',
      scheduledAt: futureSlotIso(2, 9, 30),
      postKind: 'text',
      title: '',
      caption:
        'Notes from shipping a native SQLite WAL backend without external ORM bloat.',
      hashtags: 'typescript sqlite indiehacker',
      platforms: ['x', 'threads', 'bluesky'],
    }),
  ];
}
