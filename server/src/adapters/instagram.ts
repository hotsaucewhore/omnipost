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

async function exchangeMetaLongLivedToken(
  shortLivedToken: string,
  fallbackExpiresIn?: number
): Promise<{ accessToken: string; expiresInSec: number }> {
  try {
    const llParams = new URLSearchParams({
      grant_type: 'fb_exchange_token',
      client_id: process.env.META_APP_ID ?? '',
      client_secret: process.env.META_APP_SECRET ?? '',
      fb_exchange_token: shortLivedToken,
    });
    const llRes = await fetch(
      `https://graph.facebook.com/v21.0/oauth/access_token?${llParams.toString()}`
    );
    const llJson: any = await llRes.json();
    if (llRes.ok && llJson?.access_token) {
      return {
        accessToken: String(llJson.access_token),
        expiresInSec: Number(llJson.expires_in || 5184000), // 60 days
      };
    }
  } catch {
    // Fall back to short-lived token if Meta exchange endpoint is temporarily unavailable
  }
  return {
    accessToken: shortLivedToken,
    expiresInSec: Number(fallbackExpiresIn || 3600),
  };
}

async function waitForIgContainerReady(
  containerId: string,
  token: string,
  maxAttempts = 18,
  intervalMs = 2500
): Promise<void> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const statusRes = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(
        containerId
      )}?fields=status_code,status&access_token=${encodeURIComponent(token)}`
    );
    const statusJson: any = await statusRes.json().catch(() => ({}));
    if (
      statusJson.status_code === 'FINISHED' ||
      statusJson.status_code === 'PUBLISHED'
    ) {
      return;
    }
    if (statusJson.status_code === 'ERROR' || statusJson.status_code === 'EXPIRED') {
      throw new Error(
        statusJson.status || `Instagram media container failed (${statusJson.status_code})`
      );
    }
    await sleep(intervalMs);
  }
}

async function postInstagramFirstComment(
  mediaId: string,
  commentBody: string,
  token: string
): Promise<boolean> {
  if (!commentBody.trim()) return false;
  try {
    await sleep(1800);
    const res = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(mediaId)}/comments`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: commentBody.trim().slice(0, 2200),
          access_token: token,
        }),
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

export const instagramAdapter: PlatformAdapter = {
  accountGroup: 'instagram',

  isLiveConfigured(): boolean {
    return Boolean(process.env.META_APP_ID && process.env.META_APP_SECRET);
  },

  getOAuthUrl(
    redirectUri: string,
    state: string,
    opts?: { forceReauth?: boolean }
  ) {
    const params = new URLSearchParams({
      client_id: process.env.META_APP_ID ?? '',
      redirect_uri: redirectUri,
      state,
      response_type: 'code',
      auth_type: opts?.forceReauth ? 'reauthorize' : 'rerequest',
      ...(opts?.forceReauth ? { enable_profile_selector: 'true' } : {}),
      scope:
        'instagram_basic,instagram_content_publish,pages_show_list,pages_read_engagement,business_management',
    });
    return {
      authUrl: `https://www.facebook.com/v21.0/dialog/oauth?${params.toString()}`,
    };
  },

  async listCandidateAccounts(
    code: string,
    redirectUri: string
  ): Promise<OAuthTokenBundle[]> {
    const tokenParams = new URLSearchParams({
      client_id: process.env.META_APP_ID ?? '',
      client_secret: process.env.META_APP_SECRET ?? '',
      redirect_uri: redirectUri,
      code,
    });
    const tokenRes = await fetch(
      `https://graph.facebook.com/v21.0/oauth/access_token?${tokenParams.toString()}`
    );
    const tokenJson: any = await tokenRes.json();
    if (!tokenRes.ok || tokenJson.error) {
      throw new Error(tokenJson.error?.message || 'Instagram Meta OAuth failed');
    }

    // Upgrade 1-hour Meta OAuth token to a 60-day long-lived token
    const longLived = await exchangeMetaLongLivedToken(
      String(tokenJson.access_token),
      tokenJson.expires_in
    );
    const activeToken = longLived.accessToken;

    // Discover ALL connected Instagram Business/Creator accounts across Facebook Pages & Business Portfolios
    const pagesRes = await fetch(
      `https://graph.facebook.com/v21.0/me/accounts?fields=id,name,instagram_business_account{id,username,name},connected_instagram_account{id,username,name}&access_token=${encodeURIComponent(
        activeToken
      )}`
    );
    const pagesJson: any = await pagesRes.json();
    const allPages: any[] = Array.isArray(pagesJson?.data)
      ? [...pagesJson.data]
      : [];

    try {
      const bizRes = await fetch(
        `https://graph.facebook.com/v21.0/me/businesses?fields=id,name,owned_pages{id,name,instagram_business_account{id,username,name},connected_instagram_account{id,username,name}},client_pages{id,name,instagram_business_account{id,username,name},connected_instagram_account{id,username,name}}&access_token=${encodeURIComponent(
          activeToken
        )}`
      );
      const bizJson: any = await bizRes.json();
      for (const b of bizJson?.data ?? []) {
        if (Array.isArray(b?.owned_pages?.data)) {
          allPages.push(...b.owned_pages.data);
        }
        if (Array.isArray(b?.client_pages?.data)) {
          allPages.push(...b.client_pages.data);
        }
      }
    } catch {
      // Non-fatal if business_management scope is restricted
    }

    const uniqueIg = new Map<string, OAuthTokenBundle>();
    for (const p of allPages) {
      const igAcc =
        p?.instagram_business_account || p?.connected_instagram_account;
      if (!igAcc?.id) continue;
      const igId = String(igAcc.id);
      if (!uniqueIg.has(igId)) {
        uniqueIg.set(igId, {
          accessToken: activeToken,
          rawUserAccessToken: activeToken,
          expiresInSec: longLived.expiresInSec,
          externalAccountId: igId,
          handle: igAcc.username ? `@${igAcc.username}` : '@ig.creator',
          displayName: String(igAcc.name || p?.name || 'Instagram Creator'),
        });
      }
    }

    const candidates = Array.from(uniqueIg.values());
    if (candidates.length === 0) {
      const pageNames = Array.from(
        new Set(allPages.map((p: any) => p?.name).filter(Boolean))
      );
      const detail =
        pageNames.length > 0
          ? `Found Facebook Page (${pageNames.join(', ')}), but Instagram isn't finished linking to that Page yet (check Instagram app -> Edit Profile -> Page, and make sure Instagram is switched to Creator/Business).`
          : `Meta returned 0 Facebook Pages on this login. Open https://www.facebook.com/settings/?tab=business_tools, remove OmniPost to clear cached permissions, then Sign in live again and check ALL Page & Instagram boxes.`;
      throw new Error(detail);
    }

    return candidates;
  },

  async exchangeCodeForToken(
    code: string,
    redirectUri: string
  ): Promise<OAuthTokenBundle> {
    const candidates = await this.listCandidateAccounts!(code, redirectUri);
    return candidates[0];
  },

  async publishVideo(ctx: PublishAdapterContext) {
    if (!ctx.account.accessToken || !ctx.account.externalAccountId) {
      throw new Error('Missing Instagram Graph API credentials.');
    }

    const igUserId = ctx.account.externalAccountId;
    const token = ctx.account.accessToken;
    const caption = ctx.resolvedText.combinedCaptionOrDescription.slice(0, 2200);
    const cleanHandle = ctx.account.handle.replace(/^@/, '');

    // 1. Live Instagram Single Photo & Multi-Photo Carousel (up to 20 slides)
    if (ctx.postKind === 'photo') {
      const publicUrls = (ctx.photoFilePaths ?? [])
        .slice(0, 20)
        .map((p) => resolvePublicUploadUrl(p))
        .filter((u): u is string => Boolean(u));

      if (publicUrls.length === 0) {
        throw new Error(
          'Instagram Photo & Carousel publishing requires uploaded image files on a public HTTPS origin.'
        );
      }

      let publishContainerId = '';
      if (publicUrls.length === 1) {
        ctx.onProgress('uploading', 40, 'Creating Instagram photo container...');
        const singleRes = await fetch(
          `https://graph.facebook.com/v21.0/${igUserId}/media`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              image_url: publicUrls[0],
              caption,
              access_token: token,
            }),
          }
        );
        const singleJson: any = await singleRes.json();
        if (!singleRes.ok || !singleJson?.id) {
          throw new Error(
            singleJson?.error?.message || 'Failed to create Instagram photo container'
          );
        }
        publishContainerId = String(singleJson.id);
      } else {
        const childIds: string[] = [];
        for (let i = 0; i < publicUrls.length; i++) {
          const pct = Math.min(68, 15 + Math.round(((i + 1) / publicUrls.length) * 50));
          ctx.onProgress(
            'uploading',
            pct,
            `Staging Instagram carousel slide ${i + 1}/${publicUrls.length}...`
          );
          const childRes = await fetch(
            `https://graph.facebook.com/v21.0/${igUserId}/media`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                image_url: publicUrls[i],
                is_carousel_item: true,
                access_token: token,
              }),
            }
          );
          const childJson: any = await childRes.json();
          if (!childRes.ok || !childJson?.id) {
            throw new Error(
              childJson?.error?.message ||
                `Failed to stage Instagram carousel slide ${i + 1}`
            );
          }
          childIds.push(String(childJson.id));
        }

        ctx.onProgress('processing', 75, 'Assembling Instagram carousel container...');
        const carouselRes = await fetch(
          `https://graph.facebook.com/v21.0/${igUserId}/media`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              media_type: 'CAROUSEL',
              children: childIds.join(','),
              caption,
              access_token: token,
            }),
          }
        );
        const carouselJson: any = await carouselRes.json();
        if (!carouselRes.ok || !carouselJson?.id) {
          throw new Error(
            carouselJson?.error?.message ||
              'Failed to create Instagram carousel container'
          );
        }
        publishContainerId = String(carouselJson.id);
      }

      ctx.onProgress('processing', 84, 'Waiting for Instagram media processing...');
      await waitForIgContainerReady(publishContainerId, token);

      const pubRes = await fetch(
        `https://graph.facebook.com/v21.0/${igUserId}/media_publish`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            creation_id: publishContainerId,
            access_token: token,
          }),
        }
      );
      const pubJson: any = await pubRes.json();
      if (!pubRes.ok || pubJson.error) {
        throw new Error(
          pubJson.error?.message || 'Failed to publish Instagram photo post'
        );
      }

      let firstCommentPosted = false;
      if (ctx.resolvedText.firstComment) {
        ctx.onProgress('processing', 95, 'Posting auto 1st comment on Instagram...');
        firstCommentPosted = await postInstagramFirstComment(
          String(pubJson.id),
          ctx.resolvedText.firstComment,
          token
        );
      }

      return {
        externalPostId: String(pubJson.id),
        externalUrl: `https://www.instagram.com/${cleanHandle}/`,
        firstCommentPosted,
      };
    }

    // 2. Live Instagram Reels Video
    if (!ctx.videoFilePath || !fs.existsSync(ctx.videoFilePath)) {
      throw new Error('Video file missing on relay server for Instagram Reels.');
    }

    const fileBuffer = fs.readFileSync(ctx.videoFilePath);

    ctx.onProgress('uploading', 15, 'Creating Instagram Reels resumable container...');

    const initRes = await fetch(
      `https://graph.facebook.com/v21.0/${igUserId}/media`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          media_type: 'REELS',
          upload_type: 'resumable',
          caption,
          share_to_feed: ctx.override.igShareToFeed !== false,
          access_token: token,
        }),
      }
    );
    const initJson: any = await initRes.json();
    if (!initRes.ok || initJson.error) {
      throw new Error(initJson.error?.message || 'Failed to create IG Reels container');
    }

    const containerId: string = initJson.id;
    ctx.onProgress('uploading', 50, 'Uploading video stream to Meta rupload...');

    const uploadRes = await fetch(
      `https://rupload.facebook.com/ig-api-upload/v21.0/${containerId}`,
      {
        method: 'POST',
        headers: {
          Authorization: `OAuth ${token}`,
          offset: '0',
          file_size: String(fileBuffer.byteLength),
        },
        body: fileBuffer,
      }
    );
    if (!uploadRes.ok) {
      throw new Error(`Instagram Reels binary upload failed (${uploadRes.status})`);
    }

    ctx.onProgress('processing', 80, 'Waiting for Instagram Reels transcoding...');
    await waitForIgContainerReady(containerId, token, 20, 3000);

    const pubRes = await fetch(
      `https://graph.facebook.com/v21.0/${igUserId}/media_publish`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          creation_id: containerId,
          access_token: token,
        }),
      }
    );
    const pubJson: any = await pubRes.json();
    if (!pubRes.ok || pubJson.error) {
      throw new Error(pubJson.error?.message || 'Failed to publish Instagram Reel');
    }

    let firstCommentPosted = false;
    if (ctx.resolvedText.firstComment) {
      ctx.onProgress('processing', 95, 'Posting auto 1st comment on Instagram Reel...');
      firstCommentPosted = await postInstagramFirstComment(
        String(pubJson.id),
        ctx.resolvedText.firstComment,
        token
      );
    }

    return {
      externalPostId: String(pubJson.id),
      externalUrl: `https://www.instagram.com/${cleanHandle}/`,
      firstCommentPosted,
    };
  },
};
