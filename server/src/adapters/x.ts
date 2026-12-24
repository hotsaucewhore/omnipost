import crypto from 'crypto';
import fs from 'fs';
import { OAuthTokenBundle, PlatformAdapter, PublishAdapterContext } from './types';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function uploadXChunkedVideo(
  videoPath: string,
  mimeType: string,
  accessToken: string,
  onProgress: (pct: number, msg: string) => void
): Promise<string> {
  const stat = fs.statSync(videoPath);
  const totalBytes = stat.size;

  onProgress(20, 'Initializing X video upload session...');
  const initBody = new URLSearchParams({
    command: 'INIT',
    total_bytes: String(totalBytes),
    media_type: mimeType || 'video/mp4',
    media_category: 'tweet_video',
  });
  const initRes = await fetch('https://api.x.com/2/media/upload', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: initBody.toString(),
  });
  const initJson: any = await initRes.json().catch(() => ({}));
  const mediaId = String(initJson?.data?.id || initJson?.media_id_string || '');
  if (!initRes.ok || !mediaId) {
    throw new Error(
      initJson?.detail ||
        initJson?.error ||
        `X video upload INIT failed (${initRes.status})`
    );
  }

  const chunkBytes = 4 * 1024 * 1024; // 4 MB chunks
  const totalSegments = Math.max(1, Math.ceil(totalBytes / chunkBytes));
  const fd = fs.openSync(videoPath, 'r');
  try {
    for (let seg = 0; seg < totalSegments; seg++) {
      const start = seg * chunkBytes;
      const len = Math.min(chunkBytes, totalBytes - start);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);

      const pct = Math.min(62, 24 + Math.round(((seg + 1) / totalSegments) * 38));
      onProgress(
        pct,
        `Uploading X video chunk ${seg + 1}/${totalSegments}...`
      );

      const form = new FormData();
      form.append('command', 'APPEND');
      form.append('media_id', mediaId);
      form.append('segment_index', String(seg));
      form.append('media', new Blob([buf], { type: mimeType || 'video/mp4' }), 'chunk.mp4');

      const appRes = await fetch('https://api.x.com/2/media/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
        body: form,
      });
      if (!appRes.ok) {
        throw new Error(`X video chunk ${seg + 1} upload failed (${appRes.status})`);
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  onProgress(66, 'Finalizing X video upload...');
  const finBody = new URLSearchParams({
    command: 'FINALIZE',
    media_id: mediaId,
  });
  const finRes = await fetch('https://api.x.com/2/media/upload', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: finBody.toString(),
  });
  const finJson: any = await finRes.json().catch(() => ({}));
  if (!finRes.ok) {
    throw new Error(finJson?.detail || 'X video FINALIZE failed');
  }

  let procInfo = finJson?.data?.processing_info || finJson?.processing_info;
  for (let i = 0; i < 16 && procInfo; i++) {
    const state = String(procInfo.state || '').toLowerCase();
    if (state === 'succeeded') break;
    if (state === 'failed') {
      throw new Error(
        procInfo?.error?.message || 'X video transcoding failed'
      );
    }
    const waitSec = Math.min(6, Math.max(2, Number(procInfo.check_after_secs || 3)));
    onProgress(70, 'Waiting for X video processing...');
    await sleep(waitSec * 1000);
    const stRes = await fetch(
      `https://api.x.com/2/media/upload?command=STATUS&media_id=${encodeURIComponent(
        mediaId
      )}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    const stJson: any = await stRes.json().catch(() => ({}));
    procInfo = stJson?.data?.processing_info || stJson?.processing_info;
  }

  return mediaId;
}

export const xAdapter: PlatformAdapter = {
  accountGroup: 'x',

  isLiveConfigured(): boolean {
    return Boolean(process.env.X_CLIENT_ID && process.env.X_CLIENT_SECRET);
  },

  getOAuthUrl(redirectUri: string, state: string) {
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: process.env.X_CLIENT_ID ?? '',
      redirect_uri: redirectUri,
      scope: 'tweet.read tweet.write users.read media.write offline.access',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    return {
      authUrl: `https://x.com/i/oauth2/authorize?${params.toString()}`,
      codeVerifier,
    };
  },

  async exchangeCodeForToken(
    code: string,
    redirectUri: string,
    codeVerifier?: string
  ): Promise<OAuthTokenBundle> {
    const basic = Buffer.from(
      `${process.env.X_CLIENT_ID}:${process.env.X_CLIENT_SECRET}`
    ).toString('base64');

    const body = new URLSearchParams({
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
      ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
    });

    const tokenRes = await fetch('https://api.x.com/2/oauth2/token', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });
    const tokenJson: any = await tokenRes.json();
    if (!tokenRes.ok || tokenJson.error) {
      throw new Error(tokenJson.error_description || 'X OAuth 2.0 failed');
    }

    const meRes = await fetch('https://api.x.com/2/users/me', {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });
    const meJson: any = await meRes.json();
    const user = meJson?.data ?? {};

    return {
      accessToken: tokenJson.access_token,
      refreshToken: tokenJson.refresh_token,
      expiresInSec: tokenJson.expires_in,
      externalAccountId: user.id || 'x_user',
      handle: user.username ? `@${user.username}` : '@x_creator',
      displayName: user.name || 'X Account',
    };
  },

  async publishVideo(ctx: PublishAdapterContext) {
    if (!ctx.account.accessToken) {
      throw new Error('Missing X OAuth access token.');
    }

    const mediaIds: string[] = [];

    if (
      ctx.postKind === 'video' &&
      ctx.videoFilePath &&
      fs.existsSync(ctx.videoFilePath)
    ) {
      const videoMediaId = await uploadXChunkedVideo(
        ctx.videoFilePath,
        ctx.videoMeta?.mimeType || 'video/mp4',
        ctx.account.accessToken,
        (pct, msg) => ctx.onProgress('uploading', pct, msg)
      );
      mediaIds.push(videoMediaId);
    } else if (ctx.postKind === 'photo' && ctx.photoFilePaths?.length) {
      const slice = ctx.photoFilePaths.slice(0, 4);
      ctx.onProgress('uploading', 35, `Uploading ${slice.length} photo(s) to X...`);
      for (const p of slice) {
        if (!fs.existsSync(p)) continue;
        const form = new FormData();
        form.append('media', new Blob([fs.readFileSync(p)]), 'photo.jpg');
        form.append('media_category', 'tweet_image');
        const upRes = await fetch('https://api.x.com/2/media/upload', {
          method: 'POST',
          headers: { Authorization: `Bearer ${ctx.account.accessToken}` },
          body: form,
        });
        const upJson: any = await upRes.json();
        if (upJson?.data?.id) mediaIds.push(upJson.data.id);
      }
    }

    ctx.onProgress('processing', 75, 'Publishing post to X...');

    const payload: any = {
      text: ctx.resolvedText.combinedCaptionOrDescription.slice(0, 280),
    };
    if (mediaIds.length > 0) {
      payload.media = { media_ids: mediaIds };
    }

    const tweetRes = await fetch('https://api.x.com/2/tweets', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ctx.account.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const tweetJson: any = await tweetRes.json();
    if (!tweetRes.ok || !tweetJson?.data?.id) {
      throw new Error(tweetJson?.detail || 'Failed to publish post on X');
    }

    const id = tweetJson.data.id;
    let lastTweetId: string = id;
    let threadPostsCount = 1;

    const steps = ctx.resolvedText.threadSteps ?? [];
    for (let i = 0; i < steps.length; i++) {
      const stepText = steps[i].trim();
      if (!stepText) continue;
      ctx.onProgress(
        'processing',
        Math.min(90, 78 + Math.round(((i + 1) / steps.length) * 12)),
        `Publishing X thread post ${i + 2} of ${steps.length + 1}...`
      );
      const stepRes = await fetch('https://api.x.com/2/tweets', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ctx.account.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: stepText.slice(0, 280),
          reply: { in_reply_to_tweet_id: lastTweetId },
        }),
      });
      const stepJson: any = await stepRes.json();
      if (stepRes.ok && stepJson?.data?.id) {
        lastTweetId = String(stepJson.data.id);
        threadPostsCount++;
      }
    }

    let firstCommentPosted = false;

    if (ctx.resolvedText.firstComment) {
      ctx.onProgress('processing', 94, 'Posting first-comment reply on X...');
      const replyRes = await fetch('https://api.x.com/2/tweets', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ctx.account.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: ctx.resolvedText.firstComment.slice(0, 280),
          reply: { in_reply_to_tweet_id: lastTweetId },
        }),
      });
      if (replyRes.ok) {
        firstCommentPosted = true;
      }
    }

    return {
      externalPostId: id,
      externalUrl: `https://x.com/${ctx.account.handle.replace(/^@/, '')}/status/${id}`,
      firstCommentPosted,
      ...(threadPostsCount > 1 ? { threadPostsCount } : {}),
    };
  },
};
