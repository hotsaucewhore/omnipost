import fs from 'fs';
import { OAuthTokenBundle, PlatformAdapter, PublishAdapterContext } from './types';

async function exchangeMetaLongLivedUserToken(
  shortLivedToken: string
): Promise<string> {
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
      return String(llJson.access_token);
    }
  } catch {
    // Non-fatal fallback
  }
  return shortLivedToken;
}

async function postFacebookFirstComment(
  objectId: string,
  commentBody: string | undefined,
  pageToken: string
): Promise<boolean> {
  if (!commentBody || !commentBody.trim()) return false;
  try {
    const res = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(objectId)}/comments`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: commentBody.trim(),
          access_token: pageToken,
        }),
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

export const facebookAdapter: PlatformAdapter = {
  accountGroup: 'facebook',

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
        'pages_show_list,pages_read_engagement,pages_manage_posts,business_management',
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
      throw new Error(tokenJson.error?.message || 'Facebook Meta OAuth failed');
    }

    // Upgrading user token to 60-day long-lived BEFORE calling /me/accounts produces never-expiring Page access tokens!
    const longLivedUserToken = await exchangeMetaLongLivedUserToken(
      String(tokenJson.access_token)
    );

    const pagesRes = await fetch(
      `https://graph.facebook.com/v21.0/me/accounts?fields=id,name,access_token&access_token=${encodeURIComponent(
        longLivedUserToken
      )}`
    );
    const pagesJson: any = await pagesRes.json();
    const rawPages: any[] = Array.isArray(pagesJson?.data)
      ? [...pagesJson.data]
      : [];

    try {
      const bizRes = await fetch(
        `https://graph.facebook.com/v21.0/me/businesses?fields=id,name,owned_pages{id,name,access_token},client_pages{id,name,access_token}&access_token=${encodeURIComponent(
          longLivedUserToken
        )}`
      );
      const bizJson: any = await bizRes.json();
      for (const b of bizJson?.data ?? []) {
        if (Array.isArray(b?.owned_pages?.data)) {
          rawPages.push(...b.owned_pages.data);
        }
        if (Array.isArray(b?.client_pages?.data)) {
          rawPages.push(...b.client_pages.data);
        }
      }
    } catch {
      // Non-fatal if business_management scope is restricted
    }

    const uniqueById = new Map<string, OAuthTokenBundle>();
    for (const p of rawPages) {
      if (!p?.id || !p?.access_token) continue;
      const pageId = String(p.id);
      if (!uniqueById.has(pageId)) {
        uniqueById.set(pageId, {
          accessToken: String(p.access_token),
          rawUserAccessToken: longLivedUserToken,
          externalAccountId: pageId,
          handle: String(p.name || 'Facebook Page'),
          displayName: String(p.name || 'Facebook Page'),
        });
      }
    }

    const candidates = Array.from(uniqueById.values());
    if (candidates.length === 0) {
      throw new Error(
        'No managed Facebook Page found on this Meta login. Open https://www.facebook.com/settings/?tab=business_tools, remove OmniPost to reset cached permissions, and Sign in live again checking your Facebook Page.'
      );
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
      throw new Error('Missing Facebook Page token or Page ID.');
    }

    const pageId = ctx.account.externalAccountId;
    const pageToken = ctx.account.accessToken;

    if (ctx.postKind === 'text') {
      ctx.onProgress('uploading', 50, 'Publishing text post to Facebook Page...');
      const feedRes = await fetch(
        `https://graph.facebook.com/v21.0/${pageId}/feed`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: ctx.resolvedText.combinedCaptionOrDescription,
            access_token: pageToken,
          }),
        }
      );
      const feedJson: any = await feedRes.json();
      if (!feedRes.ok || feedJson.error) {
        throw new Error(feedJson?.error?.message || 'Facebook Page text post failed');
      }
      const firstCommentPosted = await postFacebookFirstComment(
        String(feedJson.id),
        ctx.resolvedText.firstComment,
        pageToken
      );
      return {
        externalPostId: feedJson.id,
        externalUrl: `https://www.facebook.com/${feedJson.id}`,
        firstCommentPosted,
      };
    }

    if (ctx.postKind === 'photo' && ctx.photoFilePaths?.length) {
      const batch = ctx.photoFilePaths.slice(0, 20);
      ctx.onProgress(
        'uploading',
        45,
        `Uploading ${batch.length} photo(s) to Facebook Page...`
      );
      if (batch.length === 1) {
        const firstPhoto = fs.readFileSync(batch[0]);
        const form = new FormData();
        form.append('access_token', pageToken);
        form.append('message', ctx.resolvedText.combinedCaptionOrDescription);
        form.append(
          'source',
          new Blob([firstPhoto], { type: 'image/jpeg' }),
          'photo.jpg'
        );
        const photoRes = await fetch(
          `https://graph.facebook.com/v21.0/${pageId}/photos`,
          { method: 'POST', body: form }
        );
        const photoJson: any = await photoRes.json();
        if (!photoRes.ok || photoJson.error) {
          throw new Error(
            photoJson?.error?.message || 'Facebook Page photo upload failed'
          );
        }
        const targetId = String(photoJson.post_id || photoJson.id);
        const firstCommentPosted = await postFacebookFirstComment(
          targetId,
          ctx.resolvedText.firstComment,
          pageToken
        );
        return {
          externalPostId: targetId,
          externalUrl: `https://www.facebook.com/${targetId}`,
          firstCommentPosted,
        };
      }

      const mediaFbids: { media_fbid: string }[] = [];
      for (let i = 0; i < batch.length; i++) {
        const buf = fs.readFileSync(batch[i]);
        const form = new FormData();
        form.append('access_token', pageToken);
        form.append('published', 'false');
        form.append(
          'source',
          new Blob([buf], { type: 'image/jpeg' }),
          `photo_${i + 1}.jpg`
        );
        const pRes = await fetch(
          `https://graph.facebook.com/v21.0/${pageId}/photos`,
          { method: 'POST', body: form }
        );
        const pJson: any = await pRes.json();
        if (!pRes.ok || !pJson.id) {
          throw new Error(
            pJson?.error?.message || `Facebook carousel photo ${i + 1} failed`
          );
        }
        mediaFbids.push({ media_fbid: pJson.id });
      }

      const feedRes = await fetch(
        `https://graph.facebook.com/v21.0/${pageId}/feed`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: ctx.resolvedText.combinedCaptionOrDescription,
            attached_media: mediaFbids,
            access_token: pageToken,
          }),
        }
      );
      const feedJson: any = await feedRes.json();
      if (!feedRes.ok || feedJson.error) {
        throw new Error(
          feedJson?.error?.message || 'Facebook multi-photo feed post failed'
        );
      }
      const firstCommentPosted = await postFacebookFirstComment(
        String(feedJson.id),
        ctx.resolvedText.firstComment,
        pageToken
      );
      return {
        externalPostId: feedJson.id,
        externalUrl: `https://www.facebook.com/${feedJson.id}`,
        firstCommentPosted,
      };
    }

    if (!ctx.videoFilePath || !fs.existsSync(ctx.videoFilePath)) {
      throw new Error('Video file missing on relay server for Facebook upload.');
    }

    const fileBuffer = fs.readFileSync(ctx.videoFilePath);

    if (ctx.resolvedText.effectiveFbMode === 'reel') {
      ctx.onProgress('uploading', 20, 'Starting Facebook Reels upload session...');
      const startRes = await fetch(
        `https://graph.facebook.com/v21.0/${pageId}/video_reels`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            upload_phase: 'start',
            access_token: pageToken,
          }),
        }
      );
      const startJson: any = await startRes.json();
      if (!startRes.ok || !startJson.video_id) {
        throw new Error(startJson?.error?.message || 'Failed to start FB Reel upload');
      }

      const videoId: string = startJson.video_id;
      ctx.onProgress('uploading', 60, 'Uploading Facebook Reel binary...');

      const uploadRes = await fetch(
        startJson.upload_url || `https://rupload.facebook.com/video-upload/v21.0/${videoId}`,
        {
          method: 'POST',
          headers: {
            Authorization: `OAuth ${pageToken}`,
            offset: '0',
            file_size: String(fileBuffer.byteLength),
          },
          body: fileBuffer,
        }
      );
      if (!uploadRes.ok) {
        throw new Error(`Facebook Reel binary upload failed (${uploadRes.status})`);
      }

      ctx.onProgress('processing', 88, 'Finalizing Facebook Reel...');
      const finishRes = await fetch(
        `https://graph.facebook.com/v21.0/${pageId}/video_reels`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            upload_phase: 'finish',
            video_id: videoId,
            video_state: 'PUBLISHED',
            description: ctx.resolvedText.combinedCaptionOrDescription,
            access_token: pageToken,
          }),
        }
      );
      const finishJson: any = await finishRes.json();
      if (!finishRes.ok || finishJson.error) {
        throw new Error(finishJson?.error?.message || 'Failed to finalize FB Reel');
      }

      const firstCommentPosted = await postFacebookFirstComment(
        String(videoId),
        ctx.resolvedText.firstComment,
        pageToken
      );
      return {
        externalPostId: videoId,
        externalUrl: `https://www.facebook.com/reel/${videoId}`,
        firstCommentPosted,
      };
    }

    // Standard Long-Form Facebook Page Video
    ctx.onProgress('uploading', 35, 'Uploading Page Video to Facebook Graph API...');
    const formData = new FormData();
    formData.append('access_token', pageToken);
    if (ctx.resolvedText.title) {
      formData.append('title', ctx.resolvedText.title.slice(0, 255));
    }
    formData.append('description', ctx.resolvedText.combinedCaptionOrDescription);
    formData.append(
      'source',
      new Blob([fileBuffer], { type: ctx.videoMeta?.mimeType || 'video/mp4' }),
      ctx.videoMeta?.fileName || 'video.mp4'
    );

    const vidRes = await fetch(
      `https://graph-video.facebook.com/v21.0/${pageId}/videos`,
      {
        method: 'POST',
        body: formData,
      }
    );
    const vidJson: any = await vidRes.json();
    if (!vidRes.ok || vidJson.error) {
      throw new Error(vidJson?.error?.message || 'Facebook Page Video upload failed');
    }

    const firstCommentPosted = await postFacebookFirstComment(
      String(vidJson.id),
      ctx.resolvedText.firstComment,
      pageToken
    );
    return {
      externalPostId: vidJson.id,
      externalUrl: `https://www.facebook.com/watch/?v=${vidJson.id}`,
      firstCommentPosted,
    };
  },
};
