import crypto from 'crypto';

const EDITORIAL_LEGAL_CSS = `
  body {
    margin: 0;
    padding: 40px 20px;
    background: #F5F4F0;
    color: #181816;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    line-height: 1.6;
  }
  .sheet {
    max-width: 760px;
    margin: 0 auto;
    background: #FFFFFF;
    border: 1px solid #E4E2DC;
    border-radius: 12px;
    padding: 32px;
  }
  h1 { font-size: 26px; letter-spacing: -0.5px; margin-top: 4px; }
  h2 { font-size: 17px; margin-top: 28px; padding-top: 20px; border-top: 1px solid #E4E2DC; }
  p, li { color: #524F48; font-size: 14.5px; }
  .eyebrow { font-size: 12px; font-weight: 600; color: #8A867C; }
  a { color: #181816; }
`;

export function renderPrivacyHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Privacy Policy & Data Protection — OmniPost Studio</title>
  <link rel="icon" type="image/png" sizes="64x64" href="/favicon.png?v=3" />
  <link rel="shortcut icon" href="/favicon.ico?v=3" />
  <link rel="apple-touch-icon" sizes="192x192" href="/app-icon.png?v=3" />
  <style>${EDITORIAL_LEGAL_CSS}</style>
</head>
<body>
  <main class="sheet">
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:14px;">
      <img src="/app-icon.png?v=3" alt="OmniPost Studio" style="width:34px;height:34px;border-radius:8px;border:1px solid #E4E2DC;" />
      <div class="eyebrow" style="margin:0;">OmniPost Studio · Effective November 2026</div>
    </div>
    <h1>Privacy Policy, Data Protection &amp; User Data Deletion</h1>
    <p>OmniPost Studio (<code>https://omnipoststudio.com</code>) is a user-directed cross-platform publishing studio. We access, store, and transmit only the media, text, and OAuth 2.0 / AT Protocol tokens needed to publish posts explicitly initiated or scheduled by the authenticated user.</p>

    <h2>1. OAuth Scopes &amp; Minimum Necessary Data</h2>
    <ul>
      <li><strong>YouTube Data API v3:</strong> <code>https://www.googleapis.com/auth/youtube.upload</code> and <code>https://www.googleapis.com/auth/youtube.readonly</code> — used exclusively to upload user-selected Shorts and long-form videos to the user's own channel and display the connected channel title and ID.</li>
      <li><strong>Instagram, Facebook &amp; Threads (Meta):</strong> <code>instagram_basic</code>, <code>instagram_content_publish</code>, <code>pages_show_list</code>, <code>pages_read_engagement</code>, <code>pages_manage_posts</code>, <code>business_management</code>, <code>threads_basic</code>, <code>threads_content_publish</code> — used strictly to connect managed Pages/accounts and publish user-initiated Reels, carousels, videos, and posts.</li>
      <li><strong>TikTok Content Posting API:</strong> <code>user.info.basic</code>, <code>video.publish</code>, <code>video.upload</code> — used to display account identity and publish user-initiated videos.</li>
      <li><strong>X &amp; Bluesky:</strong> used strictly to publish user-composed posts, threads, and optional first-comment replies.</li>
    </ul>

    <h2>2. Data Protection &amp; Security Mechanisms for Sensitive Data</h2>
    <p>OmniPost Studio implements strict technical, cryptographic, and organizational safeguards to protect sensitive Google/YouTube API data and OAuth 2.0 credentials against unauthorized access, disclosure, alteration, or destruction:</p>
    <ul>
      <li><strong>Encryption in Transit (TLS 1.2 / TLS 1.3 &amp; HSTS):</strong> All network communications between user browsers, mobile clients, OmniPost Studio servers, and third-party APIs (including Google OAuth 2.0 and YouTube Data API v3) are encrypted using HTTPS (TLS 1.2 / TLS 1.3) with HTTP Strict Transport Security (HSTS) enforced across <code>omnipoststudio.com</code>.</li>
      <li><strong>Encryption &amp; Isolation at Rest:</strong> OAuth 2.0 access tokens and refresh tokens are stored on encrypted cloud block volumes inside isolated server-side database tables, never exposed to client-side browser storage, URLs, or third-party scripts. User passwords are never stored in plaintext and are hashed using salted <code>scrypt</code> cryptographic key derivation.</li>
      <li><strong>Strict Access Controls &amp; Workspace Isolation:</strong> Every API request is authenticated via cryptographic Bearer session tokens and scoped to the authorized workspace under strict principle-of-least-privilege access controls. Human personnel do not inspect private user OAuth tokens or unpublished media files.</li>
      <li><strong>Token Minimization &amp; Automatic Lifecycle Hygiene:</strong> Short-lived access tokens are refreshed server-side only when executing a user-authorized publish action and are permanently purged immediately upon channel disconnection or account deletion.</li>
    </ul>

    <h2>3. Google API Services Limited Use &amp; AI/ML Disclosure</h2>
    <p>OmniPost Studio's use and transfer to any other app of information received from Google APIs adheres to the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements. Specifically:</p>
    <ul>
      <li>Google/YouTube user data is used solely to provide and improve user-facing publishing features initiated by the authenticated creator.</li>
      <li>We never sell, rent, or transfer Google user data to third parties, data brokers, or advertising platforms.</li>
      <li>We strictly <strong>never</strong> use Google Workspace, Google Account, or YouTube API user data (including videos, captions, or channel metadata) to develop, improve, or train generalized or foundational artificial intelligence (AI) or machine learning (ML) models.</li>
    </ul>

    <h2>4. Data Retention, Revocation &amp; Deletion Instructions</h2>
    <p>Users can disconnect any social account in one click inside <strong>Accounts → Disconnect</strong> (immediately and permanently erasing stored OAuth access and refresh tokens), revoke Google access directly at <a href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</a>, or delete their entire OmniPost Studio account and workspaces. Meta automated data deletion requests are handled at <code>POST /api/compliance/meta-data-deletion</code>. For privacy inquiries, contact <a href="mailto:mikey@omnipoststudio.com">mikey@omnipoststudio.com</a>.</p>

    <h2>5. Public Authority &amp; Law Enforcement Requests Policy</h2>
    <p>In the event OmniPost Studio receives a request from a public authority or law enforcement agency for personal data or platform user information, we enforce the following strict safeguards:</p>
    <ul>
      <li><strong>Legality Review:</strong> Mandatory review of the formal validity, jurisdiction, and legality of every public authority request prior to any disclosure.</li>
      <li><strong>Challenging Unlawful Requests:</strong> Formal provisions to contest, narrow, or challenge any request that appears overbroad, defective, or unlawful under applicable law.</li>
      <li><strong>Data Minimization:</strong> Strict adherence to data minimization — disclosing only the narrowest minimum information legally compelled.</li>
      <li><strong>Audit Documentation:</strong> Complete written documentation of all public authority requests, our responses, the legal reasoning applied, and the actors involved.</li>
    </ul>
  </main>
</body>
</html>`;
}

export function renderTermsHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Terms of Service — OmniPost</title>
  <link rel="icon" type="image/png" sizes="64x64" href="/favicon.png?v=3" />
  <link rel="shortcut icon" href="/favicon.ico?v=3" />
  <link rel="apple-touch-icon" sizes="192x192" href="/app-icon.png?v=3" />
  <style>${EDITORIAL_LEGAL_CSS}</style>
</head>
<body>
  <main class="sheet">
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:14px;">
      <img src="/app-icon.png?v=3" alt="OmniPost Studio" style="width:34px;height:34px;border-radius:8px;border:1px solid #E4E2DC;" />
      <div class="eyebrow" style="margin:0;">OmniPost · Effective November 2026</div>
    </div>
    <h1>Terms of Service</h1>
    <p>By using OmniPost, you agree to these plainspoken terms.</p>

    <h2>1. Content Ownership</h2>
    <p>You retain 100% ownership of all videos, photos, captions, and brand assets uploaded to OmniPost. You grant OmniPost only the technical right to transcode and transmit your content to the channels you select.</p>

    <h2>2. Upstream Platform Terms</h2>
    <p>When connecting channels, you also agree to abide by the <a href="https://www.youtube.com/t/terms">YouTube Terms of Service</a>, Meta Terms of Service, TikTok Terms of Service, X User Agreement, and Bluesky Social Terms of Service.</p>

    <h2>3. Subscriptions & Cancellation</h2>
    <p>Starter ($0) is free. Paid Creator ($12/mo) and Studio ($29/mo) subscriptions are billed via Stripe and can be canceled or downgraded anytime inside Plans & Billing.</p>
  </main>
</body>
</html>`;
}

export function buildMetaDataDeletionReceipt(baseUrl: string) {
  const confirmationCode = `del_${crypto.randomBytes(6).toString('hex')}`;
  return {
    url: `${baseUrl}/privacy#deletion-${confirmationCode}`,
    confirmation_code: confirmationCode,
  };
}
