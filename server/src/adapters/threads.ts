import fs from 'fs';
import path from 'path';
import { OAuthTokenBundle, PlatformAdapter, PublishAdapterContext } from './types';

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

async function waitForThreadsContainerReady(
  creationId: string,
  token: string,
  maxAttempts = 20,
  intervalMs = 2500
): Promise<void> {
  // Brief initial settle pause so Meta Graph replicas index the new container ID
  await sleep(2200);

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const statusRes = await fetch(
      `https://graph.threads.net/v1.0/${encodeURIComponent(
        creationId
      )}?fields=status,error_message&access_token=${encodeURIComponent(token)}`
    );
    const statusJson: any = await statusRes.json().catch(() => ({}));
    const status = String(statusJson?.status || '').toUpperCase();

    if (status === 'FINISHED' || status === 'PUBLISHED') {
      return;
    }
    if (status === 'ERROR' || status === 'EXPIRED') {
      throw new Error(
        statusJson?.error_message ||
          `Threads media container failed (${status}).`
      );
    }
    await sleep(intervalMs);
  }
}

async function publishThreadsContainerWithRetry(
  creationId: string,
  token: string
): Promise<string> {
  let lastError = 'Threads publish failed';

  for (let attempt = 0; attempt < 5; attempt++) {
    const pubBody = new URLSearchParams({
      creation_id: creationId,
      access_token: token,
    });
    const pubRes = await fetch(
      'https://graph.threads.net/v1.0/me/threads_publish',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: pubBody.toString(),
      }
    );
    const pubJson: any = await pubRes.json().catch(() => ({}));
    if (pubRes.ok && pubJson?.id) {
      return String(pubJson.id);
    }

    const msg = String(pubJson?.error?.message || '');
    const code = Number(pubJson?.error?.code || 0);
    lastError = msg || `Threads publish failed (HTTP ${pubRes.status})`;

    const isPropagationLag =
      code === 24 ||
      /does not exist|cannot be found|not ready|processing/i.test(msg);
    if (!isPropagationLag) {
      break;
    }
    await sleep(2500);
  }

  throw new Error(lastError);
}

export const threadsAdapter: PlatformAdapter = {
  accountGroup: 'threads',

  isLiveConfigured(): boolean {
    return Boolean(process.env.THREADS_APP_ID && process.env.THREADS_APP_SECRET);
  },

  getOAuthUrl(redirectUri: string, state: string) {
    const params = new URLSearchParams({
      client_id: process.env.THREADS_APP_ID ?? '',
      redirect_uri: redirectUri,
      scope: 'threads_basic,threads_content_publish',
      response_type: 'code',
      state,
    });
    return {
      authUrl: `https://threads.net/oauth/authorize?${params.toString()}`,
    };
  },

  async exchangeCodeForToken(
    code: string,
    redirectUri: string
  ): Promise<OAuthTokenBundle> {
    const body = new URLSearchParams({
      client_id: process.env.THREADS_APP_ID ?? '',
      client_secret: process.env.THREADS_APP_SECRET ?? '',
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
      code,
    });

    const tokenRes = await fetch(
      'https://graph.threads.net/oauth/access_token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      }
    );
    const tokenJson: any = await tokenRes.json();
    if (!tokenRes.ok || tokenJson.error_message || !tokenJson.access_token) {
      throw new Error(
        tokenJson.error_message ||
          tokenJson?.error?.message ||
          'Threads OAuth exchange failed'
      );
    }

    let finalToken = String(tokenJson.access_token);
    let expiresInSec = Number(tokenJson.expires_in || 3600);

    // Upgrade short-lived token (1h) -> 60-day long-lived Threads token when possible
    if (process.env.THREADS_APP_SECRET) {
      try {
        const llParams = new URLSearchParams({
          grant_type: 'th_exchange_token',
          client_secret: process.env.THREADS_APP_SECRET,
          access_token: finalToken,
        });
        const llRes = await fetch(
          `https://graph.threads.net/access_token?${llParams.toString()}`
        );
        const llJson: any = await llRes.json();
        if (llRes.ok && llJson?.access_token) {
          finalToken = String(llJson.access_token);
          expiresInSec = Number(llJson.expires_in || 5184000);
        }
      } catch {
        // Keep short-lived token if exchange unavailable
      }
    }

    const meRes = await fetch(
      `https://graph.threads.net/v1.0/me?fields=id,username,name&access_token=${encodeURIComponent(
        finalToken
      )}`
    );
    const meJson: any = await meRes.json();

    return {
      accessToken: finalToken,
      expiresInSec,
      externalAccountId: String(meJson?.id || tokenJson.user_id || 'me'),
      handle: meJson?.username ? `@${meJson.username}` : '@threads.creator',
      displayName: meJson?.name || meJson?.username || 'Threads Profile',
    };
  },

  async publishVideo(ctx: PublishAdapterContext) {
    if (!ctx.account.accessToken) {
      throw new Error('Missing Threads access token.');
    }

    const token = ctx.account.accessToken;
    const textBody = ctx.resolvedText.combinedCaptionOrDescription.slice(0, 500);

    ctx.onProgress('uploading', 35, 'Creating Threads container...');

    const videoPublicUrl =
      ctx.postKind === 'video' ? resolvePublicUploadUrl(ctx.videoFilePath) : null;
    const photoPublicUrls =
      ctx.postKind === 'photo' && Array.isArray(ctx.photoFilePaths)
        ? ctx.photoFilePaths
            .map((p) => resolvePublicUploadUrl(p))
            .filter((u): u is string => Boolean(u))
            .slice(0, 10)
        : [];

    let rootCreationId = '';

    if (videoPublicUrl) {
      const createBody = new URLSearchParams({
        media_type: 'VIDEO',
        video_url: videoPublicUrl,
        text: textBody,
        access_token: token,
      });
      const createRes = await fetch(
        'https://graph.threads.net/v1.0/me/threads',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: createBody.toString(),
        }
      );
      const createJson: any = await createRes.json();
      if (!createRes.ok || !createJson?.id) {
        throw new Error(
          createJson?.error?.message || 'Threads video container creation failed'
        );
      }
      rootCreationId = String(createJson.id);
      ctx.onProgress('processing', 70, 'Waiting for Threads video processing...');
      await waitForThreadsContainerReady(rootCreationId, token, 36, 3000);
    } else if (photoPublicUrls.length === 1) {
      const createBody = new URLSearchParams({
        media_type: 'IMAGE',
        image_url: photoPublicUrls[0],
        text: textBody,
        access_token: token,
      });
      const createRes = await fetch(
        'https://graph.threads.net/v1.0/me/threads',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: createBody.toString(),
        }
      );
      const createJson: any = await createRes.json();
      if (!createRes.ok || !createJson?.id) {
        throw new Error(
          createJson?.error?.message || 'Threads image container creation failed'
        );
      }
      rootCreationId = String(createJson.id);
      await waitForThreadsContainerReady(rootCreationId, token, 15, 2000);
    } else if (photoPublicUrls.length > 1) {
      const childIds: string[] = [];
      for (const imgUrl of photoPublicUrls) {
        const itemBody = new URLSearchParams({
          media_type: 'IMAGE',
          image_url: imgUrl,
          is_carousel_item: 'true',
          access_token: token,
        });
        const itemRes = await fetch(
          'https://graph.threads.net/v1.0/me/threads',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: itemBody.toString(),
          }
        );
        const itemJson: any = await itemRes.json();
        if (itemRes.ok && itemJson?.id) {
          childIds.push(String(itemJson.id));
        }
      }
      if (childIds.length === 0) {
        throw new Error('Could not create Threads carousel item containers.');
      }
      await sleep(2200);
      const carouselBody = new URLSearchParams({
        media_type: 'CAROUSEL',
        children: childIds.join(','),
        text: textBody,
        access_token: token,
      });
      const createRes = await fetch(
        'https://graph.threads.net/v1.0/me/threads',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: carouselBody.toString(),
        }
      );
      const createJson: any = await createRes.json();
      if (!createRes.ok || !createJson?.id) {
        throw new Error(
          createJson?.error?.message || 'Threads carousel creation failed'
        );
      }
      rootCreationId = String(createJson.id);
      await waitForThreadsContainerReady(rootCreationId, token, 18, 2500);
    } else {
      const createBody = new URLSearchParams({
        media_type: 'TEXT',
        text: textBody,
        access_token: token,
      });
      const createRes = await fetch(
        'https://graph.threads.net/v1.0/me/threads',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: createBody.toString(),
        }
      );
      const createJson: any = await createRes.json();
      if (!createRes.ok || !createJson?.id) {
        throw new Error(
          createJson?.error?.message || 'Threads container creation failed'
        );
      }
      rootCreationId = String(createJson.id);
      await waitForThreadsContainerReady(rootCreationId, token, 10, 2000);
    }

    ctx.onProgress('processing', 84, 'Publishing Threads post...');
    const publishedRootId = await publishThreadsContainerWithRetry(
      rootCreationId,
      token
    );

    let lastThreadId = publishedRootId;
    let threadPostsCount = 1;

    const postThreadsReply = async (replyText: string): Promise<string | null> => {
      const cBody = new URLSearchParams({
        media_type: 'TEXT',
        text: replyText.slice(0, 500),
        reply_to_id: lastThreadId,
        access_token: token,
      });
      const cRes = await fetch('https://graph.threads.net/v1.0/me/threads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: cBody.toString(),
      });
      const cJson: any = await cRes.json().catch(() => ({}));
      if (!cRes.ok || !cJson?.id) return null;

      await waitForThreadsContainerReady(String(cJson.id), token, 10, 2000);
      return await publishThreadsContainerWithRetry(
        String(cJson.id),
        token
      ).catch(() => null);
    };

    const steps = ctx.resolvedText.threadSteps ?? [];
    for (let i = 0; i < steps.length; i++) {
      const stepText = steps[i].trim();
      if (!stepText) continue;
      ctx.onProgress(
        'processing',
        Math.min(94, 85 + Math.round(((i + 1) / steps.length) * 9)),
        `Publishing Threads post ${i + 2} of ${steps.length + 1}...`
      );
      const nextId = await postThreadsReply(stepText);
      if (nextId) {
        lastThreadId = nextId;
        threadPostsCount++;
      }
    }

    let firstCommentPosted = false;
    if (ctx.resolvedText.firstComment) {
      const fcId = await postThreadsReply(ctx.resolvedText.firstComment);
      if (fcId) firstCommentPosted = true;
    }

    const cleanHandle = ctx.account.handle.startsWith('@')
      ? ctx.account.handle
      : `@${ctx.account.handle}`;

    return {
      externalPostId: publishedRootId,
      externalUrl: `https://www.threads.net/${cleanHandle}`,
      firstCommentPosted,
      ...(threadPostsCount > 1 ? { threadPostsCount } : {}),
    };
  },
};
