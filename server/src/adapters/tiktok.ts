import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { OAuthTokenBundle, PlatformAdapter, PublishAdapterContext } from './types';

const TIKTOK_SINGLE_CHUNK_MAX_BYTES = 64 * 1024 * 1024; // 64 MB
const TIKTOK_MULTI_CHUNK_BYTES = 10 * 1024 * 1024; // 10 MB

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolvePublicUploadUrl(localFilePath?: string): string | null {
  if (!localFilePath || !fs.existsSync(localFilePath)) return null;
  const origin = (
    process.env.PUBLIC_SERVER_URL ||
    (process.env.RAILWAY_PUBLIC_DOMAIN
      ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
      : '')
  ).replace(/\/+$/, '');
  if (!origin || !origin.startsWith('https://')) return null;
  return `${origin}/uploads/${encodeURIComponent(path.basename(localFilePath))}`;
}

/**
 * TikTok Content Posting API v2 chunking rule:
 * - <= 64 MB: single chunk (chunkSize = fileSize, totalChunkCount = 1)
 * - > 64 MB: chunkSize = 10 MB, totalChunkCount = floor(fileSize / chunkSize),
 *   with the final chunk absorbing the remainder (< 20 MB, within TikTok's 128 MB max).
 */
export function computeTikTokChunkPlan(fileSize: number): {
  chunkSize: number;
  totalChunkCount: number;
  ranges: Array<{ start: number; end: number }>;
} {
  if (fileSize <= TIKTOK_SINGLE_CHUNK_MAX_BYTES) {
    return {
      chunkSize: fileSize,
      totalChunkCount: 1,
      ranges: [{ start: 0, end: Math.max(0, fileSize - 1) }],
    };
  }
  const chunkSize = TIKTOK_MULTI_CHUNK_BYTES;
  const totalChunkCount = Math.max(1, Math.floor(fileSize / chunkSize));
  const ranges: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < totalChunkCount; i++) {
    const start = i * chunkSize;
    const end =
      i === totalChunkCount - 1 ? fileSize - 1 : start + chunkSize - 1;
    ranges.push({ start, end });
  }
  return { chunkSize, totalChunkCount, ranges };
}

async function pollTikTokPublishStatus(
  publishId: string,
  accessToken: string,
  maxAttempts = 5
): Promise<void> {
  for (let i = 0; i < maxAttempts; i++) {
    await sleep(2200);
    try {
      const res = await fetch(
        'https://open.tiktokapis.com/v2/post/publish/status/fetch/',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
          },
          body: JSON.stringify({ publish_id: publishId }),
        }
      );
      const json: any = await res.json().catch(() => ({}));
      const st = String(json?.data?.status || '').toUpperCase();
      if (st === 'PUBLISH_COMPLETE' || st === 'SEND_TO_USER_INBOX') {
        return;
      }
      if (st === 'FAILED') {
        throw new Error(
          json?.data?.fail_reason || 'TikTok reported publish failure during processing.'
        );
      }
    } catch (err: any) {
      if (err?.message && !/fetch|abort|network/i.test(err.message)) {
        throw err;
      }
    }
  }
}

export const tiktokAdapter: PlatformAdapter = {
  accountGroup: 'tiktok',

  isLiveConfigured(): boolean {
    return Boolean(process.env.TIKTOK_CLIENT_KEY && process.env.TIKTOK_CLIENT_SECRET);
  },

  getOAuthUrl(redirectUri: string, state: string) {
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');

    const params = new URLSearchParams({
      client_key: process.env.TIKTOK_CLIENT_KEY ?? '',
      scope: 'user.info.basic,video.publish,video.upload',
      response_type: 'code',
      redirect_uri: redirectUri,
      state,
      disable_auto_auth: '1',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    return {
      authUrl: `https://www.tiktok.com/v2/auth/authorize/?${params.toString()}`,
      codeVerifier,
    };
  },

  async exchangeCodeForToken(
    code: string,
    redirectUri: string,
    codeVerifier?: string
  ): Promise<OAuthTokenBundle> {
    const body = new URLSearchParams({
      client_key: process.env.TIKTOK_CLIENT_KEY ?? '',
      client_secret: process.env.TIKTOK_CLIENT_SECRET ?? '',
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
      ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
    });

    const tokenRes = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const tokenJson: any = await tokenRes.json();
    if (!tokenRes.ok || tokenJson.error) {
      throw new Error(tokenJson.error_description || 'TikTok token exchange failed');
    }

    // user.info.basic grants open_id, display_name & avatar_url (username requires user.info.profile)
    const userRes = await fetch(
      'https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url',
      {
        headers: { Authorization: `Bearer ${tokenJson.access_token}` },
      }
    );
    const userJson: any = await userRes.json();
    const user = userJson?.data?.user ?? {};
    const realName = String(user.display_name || '').trim();
    const derivedHandle = user.username
      ? `@${user.username}`
      : realName
      ? `@${realName.replace(/[^a-zA-Z0-9._]/g, '').toLowerCase() || 'tiktok.live'}`
      : `@tiktok.${String(tokenJson.open_id || '').slice(0, 6) || 'live'}`;

    return {
      accessToken: tokenJson.access_token,
      refreshToken: tokenJson.refresh_token,
      expiresInSec: tokenJson.expires_in,
      externalAccountId: tokenJson.open_id || user.open_id || 'tiktok_user',
      handle: derivedHandle,
      displayName: realName || 'TikTok Live Account',
    };
  },

  async publishVideo(ctx: PublishAdapterContext) {
    if (!ctx.account.accessToken) {
      throw new Error('Missing TikTok OAuth access token.');
    }

    ctx.onProgress('uploading', 15, 'Initializing TikTok Content Posting API v2...');

    // Mandatory TikTok Content Posting API v2 prerequisite: query creator_info first
    let allowedPrivacyOptions: string[] = [];
    try {
      const ciRes = await fetch(
        'https://open.tiktokapis.com/v2/post/publish/creator_info/query/',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ctx.account.accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
          },
        }
      );
      const ciJson: any = await ciRes.json();
      if (Array.isArray(ciJson?.data?.privacy_level_options)) {
        allowedPrivacyOptions = ciJson.data.privacy_level_options;
      }
    } catch {
      // Non-fatal if creator_info query fails
    }

    let preferredPrivacy: string = ctx.override.tiktokPrivacy ?? 'PUBLIC_TO_EVERYONE';
    if (
      allowedPrivacyOptions.length > 0 &&
      !allowedPrivacyOptions.includes(preferredPrivacy)
    ) {
      preferredPrivacy = allowedPrivacyOptions.includes('SELF_ONLY')
        ? 'SELF_ONLY'
        : allowedPrivacyOptions[0];
    }

    // 1. Live TikTok Photo Mode Carousel (up to 35 slides via PULL_FROM_URL)
    if (ctx.postKind === 'photo') {
      const publicUrls = (ctx.photoFilePaths ?? [])
        .slice(0, 35)
        .map((p) => resolvePublicUploadUrl(p))
        .filter((u): u is string => Boolean(u));

      if (publicUrls.length === 0) {
        throw new Error(
          'TikTok Photo Mode requires uploaded photo files on a verified HTTPS origin.'
        );
      }

      ctx.onProgress(
        'uploading',
        45,
        `Publishing ${publicUrls.length} slide(s) to TikTok Photo Mode...`
      );

      const photoPayload = (privacyLevel: string) => ({
        post_info: {
          title: (ctx.resolvedText.title || ctx.resolvedText.combinedCaptionOrDescription || '').slice(0, 90),
          description: ctx.resolvedText.combinedCaptionOrDescription.slice(0, 4000),
          privacy_level: privacyLevel,
          disable_comment: ctx.override.tiktokAllowComments === false,
          auto_add_music: true,
        },
        source_info: {
          source: 'PULL_FROM_URL',
          photo_cover_index: 0,
          photo_images: publicUrls,
        },
        post_mode: 'DIRECT_POST',
        media_type: 'PHOTO',
      });

      let pRes = await fetch(
        'https://open.tiktokapis.com/v2/post/publish/content/init/',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ctx.account.accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
          },
          body: JSON.stringify(photoPayload(preferredPrivacy)),
        }
      );
      let pJson: any = await pRes.json();

      if ((!pRes.ok || pJson?.error?.code !== 'ok') && preferredPrivacy !== 'SELF_ONLY') {
        pRes = await fetch(
          'https://open.tiktokapis.com/v2/post/publish/content/init/',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${ctx.account.accessToken}`,
              'Content-Type': 'application/json; charset=UTF-8',
            },
            body: JSON.stringify(photoPayload('SELF_ONLY')),
          }
        );
        pJson = await pRes.json();
      }

      if (!pRes.ok || pJson?.error?.code !== 'ok' || !pJson?.data?.publish_id) {
        throw new Error(
          pJson?.error?.message || 'TikTok Photo Mode init failed'
        );
      }

      const publishId = String(pJson.data.publish_id);
      ctx.onProgress('processing', 85, 'Checking TikTok Photo Mode publish status...');
      await pollTikTokPublishStatus(publishId, ctx.account.accessToken);

      return {
        externalPostId: publishId,
        externalUrl: `https://www.tiktok.com/${ctx.account.handle}`,
      };
    }

    // 2. Live TikTok Direct Post Video (with automatic >64 MB multi-chunk streaming)
    if (!ctx.videoFilePath || !fs.existsSync(ctx.videoFilePath)) {
      throw new Error('Video file missing on relay server for TikTok Direct Post.');
    }

    const stat = fs.statSync(ctx.videoFilePath);
    const fileSize = stat.size;
    const chunkPlan = computeTikTokChunkPlan(fileSize);

    const buildInitPayload = (privacyLevel: string) => ({
      post_info: {
        title: ctx.resolvedText.combinedCaptionOrDescription.slice(0, 2200),
        privacy_level: privacyLevel,
        disable_comment: ctx.override.tiktokAllowComments === false,
        disable_duet: ctx.override.tiktokAllowDuet === false,
        disable_stitch: ctx.override.tiktokAllowStitch === false,
      },
      source_info: {
        source: 'FILE_UPLOAD',
        video_size: fileSize,
        chunk_size: chunkPlan.chunkSize,
        total_chunk_count: chunkPlan.totalChunkCount,
      },
    });

    const requestInit = async (privacyLevel: string) => {
      const r = await fetch(
        'https://open.tiktokapis.com/v2/post/publish/video/init/',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ctx.account.accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
          },
          body: JSON.stringify(buildInitPayload(privacyLevel)),
        }
      );
      const j: any = await r.json();
      return { ok: r.ok, json: j };
    };

    let { ok: initOk, json: initJson } = await requestInit(preferredPrivacy);

    // Fallback to SELF_ONLY if creator's TikTok account privacy restricts public direct post
    if ((!initOk || initJson?.error?.code !== 'ok') && preferredPrivacy !== 'SELF_ONLY') {
      ({ ok: initOk, json: initJson } = await requestInit('SELF_ONLY'));
    }

    // Fallback to Inbox Draft upload (video.upload) if Direct Post is blocked on that profile
    if (!initOk || initJson?.error?.code !== 'ok') {
      const inboxRes = await fetch(
        'https://open.tiktokapis.com/v2/post/publish/inbox/video/init/',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ctx.account.accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
          },
          body: JSON.stringify({
            source_info: {
              source: 'FILE_UPLOAD',
              video_size: fileSize,
              chunk_size: chunkPlan.chunkSize,
              total_chunk_count: chunkPlan.totalChunkCount,
            },
          }),
        }
      );
      const inboxJson: any = await inboxRes.json();
      if (inboxRes.ok && inboxJson?.error?.code === 'ok') {
        initOk = true;
        initJson = inboxJson;
      }
    }

    if (!initOk || initJson?.error?.code !== 'ok') {
      throw new Error(
        initJson?.error?.message || 'TikTok video init failed'
      );
    }

    const uploadUrl: string = initJson.data.upload_url;
    const publishId: string = initJson.data.publish_id;
    const mimeType = ctx.videoMeta?.mimeType || 'video/mp4';

    const fd = fs.openSync(ctx.videoFilePath, 'r');
    try {
      for (let idx = 0; idx < chunkPlan.ranges.length; idx++) {
        const { start, end } = chunkPlan.ranges[idx];
        const len = end - start + 1;
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, start);

        const pct = Math.min(
          82,
          25 + Math.round(((idx + 1) / chunkPlan.ranges.length) * 55)
        );
        ctx.onProgress(
          'uploading',
          pct,
          chunkPlan.ranges.length > 1
            ? `Uploading video chunk ${idx + 1}/${chunkPlan.ranges.length} to TikTok...`
            : 'Uploading video binary to TikTok...'
        );

        const putRes = await fetch(uploadUrl, {
          method: 'PUT',
          headers: {
            'Content-Type': mimeType,
            'Content-Length': String(len),
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          },
          body: buf,
        });

        if (!putRes.ok) {
          throw new Error(
            `TikTok binary upload failed on chunk ${idx + 1} (${putRes.status})`
          );
        }
      }
    } finally {
      fs.closeSync(fd);
    }

    ctx.onProgress('processing', 90, 'Confirming TikTok publish status...');
    await pollTikTokPublishStatus(publishId, ctx.account.accessToken);

    return {
      externalPostId: publishId,
      externalUrl: `https://www.tiktok.com/${ctx.account.handle}`,
    };
  },
};
