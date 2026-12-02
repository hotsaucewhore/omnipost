import fs from 'fs';
import { OAuthTokenBundle, PlatformAdapter, PublishAdapterContext } from './types';

const LINKEDIN_HEADERS = (token: string) => ({
  Authorization: `Bearer ${token}`,
  'Content-Type': 'application/json',
  'LinkedIn-Version': '202501',
  'X-Restli-Protocol-Version': '2.0.0',
});

async function uploadLinkedInImage(
  token: string,
  ownerUrn: string,
  imagePath: string
): Promise<string | null> {
  if (!fs.existsSync(imagePath)) return null;
  const initRes = await fetch(
    'https://api.linkedin.com/rest/images?action=initializeUpload',
    {
      method: 'POST',
      headers: LINKEDIN_HEADERS(token),
      body: JSON.stringify({
        initializeUploadRequest: { owner: ownerUrn },
      }),
    }
  );
  const initJson: any = await initRes.json().catch(() => ({}));
  const uploadUrl = initJson?.value?.uploadUrl;
  const imageUrn = initJson?.value?.image;
  if (!initRes.ok || !uploadUrl || !imageUrn) return null;

  const buf = fs.readFileSync(imagePath);
  const putRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/octet-stream',
    },
    body: buf,
  });
  return putRes.ok ? String(imageUrn) : null;
}

async function uploadLinkedInVideo(
  token: string,
  ownerUrn: string,
  videoPath: string
): Promise<string | null> {
  if (!fs.existsSync(videoPath)) return null;
  const buf = fs.readFileSync(videoPath);

  const initRes = await fetch(
    'https://api.linkedin.com/rest/videos?action=initializeUpload',
    {
      method: 'POST',
      headers: LINKEDIN_HEADERS(token),
      body: JSON.stringify({
        initializeUploadRequest: {
          owner: ownerUrn,
          fileSizeBytes: buf.byteLength,
          uploadCaptions: false,
          uploadThumbnail: false,
        },
      }),
    }
  );
  const initJson: any = await initRes.json().catch(() => ({}));
  const instructions = initJson?.value?.uploadInstructions ?? [];
  const videoUrn = initJson?.value?.video;
  const uploadToken = initJson?.value?.uploadToken ?? '';
  if (!initRes.ok || !videoUrn || instructions.length === 0) return null;

  const uploadedPartIds: string[] = [];
  for (const part of instructions) {
    const start = Number(part.firstByte ?? 0);
    const end = Number(part.lastByte ?? buf.byteLength - 1) + 1;
    const chunk = buf.subarray(start, end);
    const partRes = await fetch(String(part.uploadUrl), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: chunk,
    });
    if (!partRes.ok) return null;
    const etag = partRes.headers.get('etag')?.replace(/"/g, '') || '';
    if (etag) uploadedPartIds.push(etag);
  }

  await fetch('https://api.linkedin.com/rest/videos?action=finalizeUpload', {
    method: 'POST',
    headers: LINKEDIN_HEADERS(token),
    body: JSON.stringify({
      finalizeUploadRequest: {
        video: videoUrn,
        uploadToken,
        uploadedPartIds,
      },
    }),
  }).catch(() => null);

  return String(videoUrn);
}

export const linkedinAdapter: PlatformAdapter = {
  accountGroup: 'linkedin',

  isLiveConfigured(): boolean {
    return Boolean(
      process.env.LINKEDIN_CLIENT_ID && process.env.LINKEDIN_CLIENT_SECRET
    );
  },

  getOAuthUrl(redirectUri: string, state: string) {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: process.env.LINKEDIN_CLIENT_ID ?? '',
      redirect_uri: redirectUri,
      state,
      scope: 'openid profile w_member_social',
    });
    return {
      authUrl: `https://www.linkedin.com/oauth/v2/authorization?${params.toString()}`,
    };
  },

  async exchangeCodeForToken(
    code: string,
    redirectUri: string
  ): Promise<OAuthTokenBundle> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: process.env.LINKEDIN_CLIENT_ID ?? '',
      client_secret: process.env.LINKEDIN_CLIENT_SECRET ?? '',
    });

    const tokenRes = await fetch(
      'https://www.linkedin.com/oauth/v2/accessToken',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      }
    );
    const tokenJson: any = await tokenRes.json();
    if (!tokenRes.ok || !tokenJson.access_token) {
      throw new Error(tokenJson.error_description || 'LinkedIn OAuth failed');
    }

    const meRes = await fetch('https://api.linkedin.com/v2/userinfo', {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });
    const meJson: any = await meRes.json();

    return {
      accessToken: tokenJson.access_token,
      expiresInSec: tokenJson.expires_in,
      externalAccountId: `urn:li:person:${meJson.sub}`,
      handle: meJson.name || 'LinkedIn Member',
      displayName: meJson.name || 'LinkedIn Profile',
    };
  },

  async publishVideo(ctx: PublishAdapterContext) {
    if (!ctx.account.accessToken || !ctx.account.externalAccountId) {
      throw new Error('Missing LinkedIn access token or member URN.');
    }

    const token = ctx.account.accessToken;
    const ownerUrn = ctx.account.externalAccountId;
    let contentBlock: Record<string, any> | undefined;

    if (ctx.postKind === 'video' && ctx.videoFilePath) {
      ctx.onProgress('uploading', 40, 'Uploading video to LinkedIn...');
      const videoUrn = await uploadLinkedInVideo(
        token,
        ownerUrn,
        ctx.videoFilePath
      );
      if (videoUrn) {
        contentBlock = {
          media: {
            title: (ctx.resolvedText.title || 'Video').slice(0, 200),
            id: videoUrn,
          },
        };
      }
    } else if (
      ctx.postKind === 'photo' &&
      ctx.photoFilePaths &&
      ctx.photoFilePaths.length > 0
    ) {
      ctx.onProgress('uploading', 40, 'Uploading photos to LinkedIn...');
      const imageUrns: string[] = [];
      for (const p of ctx.photoFilePaths.slice(0, 9)) {
        const urn = await uploadLinkedInImage(token, ownerUrn, p);
        if (urn) imageUrns.push(urn);
      }
      if (imageUrns.length === 1) {
        contentBlock = { media: { id: imageUrns[0] } };
      } else if (imageUrns.length > 1) {
        contentBlock = {
          multiImage: {
            images: imageUrns.map((id) => ({ id })),
          },
        };
      }
    }

    ctx.onProgress('processing', 75, 'Publishing post to LinkedIn...');

    const postRes = await fetch('https://api.linkedin.com/rest/posts', {
      method: 'POST',
      headers: LINKEDIN_HEADERS(token),
      body: JSON.stringify({
        author: ownerUrn,
        commentary: ctx.resolvedText.combinedCaptionOrDescription.slice(0, 3000),
        visibility: 'PUBLIC',
        distribution: {
          feedDistribution: 'MAIN_FEED',
          targetEntities: [],
          thirdPartyDistributionChannels: [],
        },
        ...(contentBlock ? { content: contentBlock } : {}),
        lifecycleState: 'PUBLISHED',
        isReshareDisabledByAuthor: false,
      }),
    });

    if (!postRes.ok) {
      const errTxt = await postRes.text();
      throw new Error(`LinkedIn publish failed: ${errTxt}`);
    }

    const postUrn = postRes.headers.get('x-restli-id') || `li_${Date.now()}`;
    return {
      externalPostId: postUrn,
      externalUrl: `https://www.linkedin.com/feed/update/${postUrn}/`,
    };
  },
};
