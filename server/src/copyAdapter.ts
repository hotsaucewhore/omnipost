import {
  MasterDraft,
  PlatformId,
  PLATFORM_ORDER,
  PLATFORM_SPECS,
  PostKind,
  extractFirstUrl,
} from '../../shared/platforms';

function formatHashtags(raw: string): string {
  return raw
    .split(/[\s,]+/)
    .map((t) => t.trim().replace(/^#+/, ''))
    .filter(Boolean)
    .map((t) => `#${t}`)
    .join(' ');
}

function trimTextToLimit(raw: string, maxChars: number): string {
  const clean = raw.trim();
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 3) return clean.slice(0, maxChars);
  const sliced = clean.slice(0, maxChars - 1);
  const lastSpace = sliced.lastIndexOf(' ');
  const base = lastSpace > maxChars * 0.6 ? sliced.slice(0, lastSpace) : sliced;
  return `${base.trimEnd()}…`;
}

export interface AdaptedCopyResult {
  engine: 'gemini_live' | 'smart_rules';
  suggestedMasterTitle?: string;
  suggestedFirstComment?: string;
  platformOverrides: Partial<
    Record<
      PlatformId,
      {
        customTitle?: string;
        customCaption: string;
        customHashtags?: string;
        rationale: string;
      }
    >
  >;
}

function buildRuleBasedAdaptation(params: {
  master: MasterDraft;
  postKind: PostKind;
  enabledPlatforms: PlatformId[];
}): AdaptedCopyResult {
  const rawCaption = params.master.caption.trim();
  const rawTitle = params.master.title.trim();
  const rawTags = params.master.hashtags.trim();
  const firstUrl = extractFirstUrl(rawCaption);

  const cleanBody = firstUrl
    ? rawCaption.replace(firstUrl, '').replace(/\s{2,}/g, ' ').trim()
    : rawCaption;
  const firstLine = (
    rawTitle ||
    cleanBody.split(/[\n.!?]/)[0]?.trim() ||
    cleanBody.slice(0, 72)
  ).trim();

  const normalizedTags = formatHashtags(rawTags)
    .split(/\s+/)
    .filter(Boolean);
  const top3Tags = normalizedTags.slice(0, 3).join(' ');
  const top5Tags = normalizedTags.slice(0, 5).join(' ');

  const suggestedFirstComment =
    params.master.firstComment?.trim() ||
    (firstUrl ? `Full link -> ${firstUrl}` : undefined);

  const platformOverrides: AdaptedCopyResult['platformOverrides'] = {};

  for (const pid of params.enabledPlatforms) {
    if (!PLATFORM_SPECS[pid]) continue;

    if (pid === 'youtube_shorts') {
      const punchyTitle = trimTextToLimit(
        firstLine.replace(/#shorts/gi, '').trim(),
        68
      );
      platformOverrides.youtube_shorts = {
        customTitle: punchyTitle.includes('#Shorts')
          ? punchyTitle
          : `${punchyTitle} #Shorts`,
        customCaption: cleanBody,
        customHashtags: top3Tags,
        rationale: 'Short curiosity title (<70 chars) + #Shorts tag & clean description',
      };
    } else if (pid === 'youtube_long') {
      const seoTitle = trimTextToLimit(firstLine, 88);
      platformOverrides.youtube_long = {
        customTitle: seoTitle,
        customCaption: `${cleanBody}${
          firstUrl ? `\n\nResources mentioned:\n${firstUrl}` : ''
        }\n\nSubscribe for weekly creator workflows.`,
        customHashtags: top3Tags,
        rationale: 'SEO-readable title (<90 chars) + structured description with CTA',
      };
    } else if (pid === 'tiktok') {
      const hook = trimTextToLimit(cleanBody, 220);
      platformOverrides.tiktok = {
        customCaption: hook,
        customHashtags: top5Tags,
        rationale: 'Tight mobile-screen hook + top 5 discovery hashtags',
      };
    } else if (pid === 'instagram_reels') {
      platformOverrides.instagram_reels = {
        customCaption: cleanBody,
        customHashtags: top5Tags,
        rationale: 'Clean caption body (link moved to 1st comment) + 5 focused hashtags',
      };
    } else if (pid === 'facebook_video') {
      platformOverrides.facebook_video = {
        customTitle: trimTextToLimit(firstLine, 85),
        customCaption: cleanBody,
        customHashtags: top3Tags,
        rationale: 'Conversation-friendly Page caption + link tucked in 1st comment',
      };
    } else if (pid === 'x') {
      const xBody = trimTextToLimit(
        cleanBody,
        top3Tags ? Math.max(180, 275 - top3Tags.length) : 275
      );
      platformOverrides.x = {
        customCaption: xBody,
        customHashtags: top3Tags.split(/\s+/).slice(0, 2).join(' '),
        rationale: 'Punchy <280 char hook (max 2 hashtags, link in auto-reply)',
      };
    } else if (pid === 'threads') {
      const threadsBody = trimTextToLimit(cleanBody, 460);
      platformOverrides.threads = {
        customCaption: threadsBody,
        customHashtags: normalizedTags[0] || '',
        rationale: 'Conversational Threads opener with 1 topic tag (no hashtag clutter)',
      };
    } else if (pid === 'bluesky') {
      const bskyBody = trimTextToLimit(cleanBody, 270);
      platformOverrides.bluesky = {
        customCaption: bskyBody,
        customHashtags: top3Tags.split(/\s+/).slice(0, 2).join(' '),
        rationale: 'Crisp ≤300 char Bluesky post tailored for clean feed readability',
      };
    }
  }

  return {
    engine: 'smart_rules',
    suggestedMasterTitle: rawTitle || trimTextToLimit(firstLine, 75),
    suggestedFirstComment,
    platformOverrides,
  };
}

export async function adaptCopyForPlatforms(params: {
  master: MasterDraft;
  postKind: PostKind;
  enabledPlatforms: PlatformId[];
}): Promise<AdaptedCopyResult> {
  const validTargets = params.enabledPlatforms.filter((pid) =>
    PLATFORM_ORDER.includes(pid)
  );
  const targets: PlatformId[] =
    validTargets.length > 0 ? validTargets : ['tiktok', 'instagram_reels', 'youtube_shorts', 'x', 'threads', 'bluesky'];

  const fallback = buildRuleBasedAdaptation({
    master: params.master,
    postKind: params.postKind,
    enabledPlatforms: targets,
  });

  const geminiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!geminiKey) {
    return fallback;
  }

  try {
    const prompt = [
      'You are an expert social media growth editor for OmniPost Studio.',
      `Post format: ${params.postKind}.`,
      `Original title: ${params.master.title || '(none)'}`,
      `Original caption: ${params.master.caption}`,
      `Original hashtags: ${params.master.hashtags || '(none)'}`,
      `Target platforms: ${targets.join(', ')}`,
      '',
      'Return ONLY valid JSON with keys:',
      '{ "suggestedMasterTitle": string, "suggestedFirstComment": string|null, "platformOverrides": { "<platformId>": { "customTitle"?: string, "customCaption": string, "customHashtags": string, "rationale": string } } }',
      'Rules:',
      '- Keep the creator voice authentic and concise (no cheesy buzzwords or spammy emojis).',
      '- Respect strict platform limits: x <= 265 chars, bluesky <= 280 chars, threads <= 460 chars, youtube_shorts title <= 70 chars with #Shorts.',
      '- Move any external URL out of the main caption into suggestedFirstComment.',
      '- Keep threads to at most 1 topic tag and x/bluesky to at most 2 hashtags.',
    ].join('\n');

    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(
        geminiKey
      )}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.45,
            responseMimeType: 'application/json',
          },
        }),
        signal: AbortSignal.timeout(12000),
      }
    );

    if (!res.ok) return fallback;
    const json: any = await res.json();
    const rawText = json?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) return fallback;

    const parsed = JSON.parse(rawText);
    const mergedOverrides: AdaptedCopyResult['platformOverrides'] = {
      ...fallback.platformOverrides,
    };

    for (const pid of targets) {
      const candidate = parsed?.platformOverrides?.[pid];
      if (candidate && typeof candidate.customCaption === 'string' && candidate.customCaption.trim()) {
        const spec = PLATFORM_SPECS[pid];
        mergedOverrides[pid] = {
          customTitle:
            typeof candidate.customTitle === 'string' && candidate.customTitle.trim()
              ? trimTextToLimit(candidate.customTitle.trim(), spec.maxTitleChars || 100)
              : fallback.platformOverrides[pid]?.customTitle,
          customCaption: trimTextToLimit(
            candidate.customCaption.trim(),
            spec.maxCaptionChars
          ),
          customHashtags:
            typeof candidate.customHashtags === 'string'
              ? candidate.customHashtags.trim()
              : fallback.platformOverrides[pid]?.customHashtags,
          rationale:
            typeof candidate.rationale === 'string' && candidate.rationale.trim()
              ? candidate.rationale.trim()
              : fallback.platformOverrides[pid]?.rationale || 'AI-tailored for platform',
        };
      }
    }

    return {
      engine: 'gemini_live',
      suggestedMasterTitle:
        typeof parsed?.suggestedMasterTitle === 'string' && parsed.suggestedMasterTitle.trim()
          ? parsed.suggestedMasterTitle.trim()
          : fallback.suggestedMasterTitle,
      suggestedFirstComment:
        typeof parsed?.suggestedFirstComment === 'string' && parsed.suggestedFirstComment.trim()
          ? parsed.suggestedFirstComment.trim()
          : fallback.suggestedFirstComment,
      platformOverrides: mergedOverrides,
    };
  } catch {
    return fallback;
  }
}
