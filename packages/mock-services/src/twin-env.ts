/**
 * Single canonical Simulation Mode environment generator (`buildMockServicesEnv`).
 *
 * Maps every external-service `*_BASE_URL`, `*_URL`, `*_ENDPOINT`, `*_ORIGIN`, and
 * deterministic dev credential to the local loopback `packages/mock-services` gateway
 * so the real application stack boots with zero external egress.
 */
import {
  DEFAULT_CLOUD_CALENDAR_SECRET,
  DEFAULT_CLOUD_SERVICE_SECRET,
  DEFAULT_CLOUD_STAGING_TOKEN,
} from "./services/cloud-auth.ts";

export interface BuildMockServicesEnvOptions {
  cfAccessTeam?: string;
  cfAccessAud?: string;
  blooioApiKey?: string;
  surplusApiKey?: string;
  openaiApiKey?: string;
  turnstileSecret?: string;
}

export interface MockServicesEnvOptions extends BuildMockServicesEnvOptions {
  /** Primary loopback URL of `MockServicesServer` (e.g. `http://127.0.0.1:4900`). */
  baseUrl: string;
  /** Optional root-mounted loopback R2/S3 endpoint (falls back to `${baseUrl}/s3`). */
  r2Endpoint?: string;
  /** Optional root-mounted loopback Eliza Cloud origin (falls back to `${baseUrl}/cloud`). */
  cloudOrigin?: string;
  /** Optional shared secrets for Eliza Cloud surfaces. */
  serviceSecret?: string;
  calendarSecret?: string;
  stagingServerToken?: string;
  /** Optional isolated R2 bucket names & credentials. */
  photosBucket?: { bucket: string; accessKeyId: string; secretAccessKey: string };
  backupsBucket?: { bucket: string; accessKeyId: string; secretAccessKey: string };
  trajectoriesBucket?: { bucket: string; accessKeyId: string; secretAccessKey: string };
  /** Additional overrides merged last. */
  extra?: Record<string, string>;
}

export const DEFAULT_SIM_R2_BUCKETS = {
  photos: {
    bucket: "sim-photos",
    accessKeyId: "AKIASIMPHOTOS0000001",
    secretAccessKey: "sim-photos-secret-access-key-00000001",
  },
  backups: {
    bucket: "sim-backups",
    accessKeyId: "AKIASIMBACKUPS000002",
    secretAccessKey: "sim-backups-secret-access-key-0000002",
  },
  trajectories: {
    bucket: "sim-trajectories",
    accessKeyId: "AKIASIMTRAJ000000003",
    secretAccessKey: "sim-trajectories-secret-access-key-03",
  },
} as const;
for (const value of Object.values(DEFAULT_SIM_R2_BUCKETS)) {
  if (value !== null && typeof value === "object") Object.freeze(value);
}
Object.freeze(DEFAULT_SIM_R2_BUCKETS);

export function buildMockServicesEnv(opts: MockServicesEnvOptions): Record<string, string>;
export function buildMockServicesEnv(
  baseUrl: string,
  opts?: BuildMockServicesEnvOptions,
): Record<string, string>;
export function buildMockServicesEnv(
  optsOrUrl: MockServicesEnvOptions | string,
  maybeOpts?: BuildMockServicesEnvOptions,
): Record<string, string> {
  const opts: MockServicesEnvOptions =
    typeof optsOrUrl === "string"
      ? { baseUrl: optsOrUrl, ...(maybeOpts ?? {}) }
      : optsOrUrl;
  const base = opts.baseUrl.replace(/\/+$/, "");
  const r2Endpoint = (opts.r2Endpoint ?? `${base}/s3`).replace(/\/+$/, "");
  const cloudOrigin = (opts.cloudOrigin ?? base).replace(/\/+$/, "");
  const serviceSecret = opts.serviceSecret ?? DEFAULT_CLOUD_SERVICE_SECRET;
  const calendarSecret = opts.calendarSecret ?? DEFAULT_CLOUD_CALENDAR_SECRET;
  const stagingServerToken = opts.stagingServerToken ?? DEFAULT_CLOUD_STAGING_TOKEN;

  const photos = opts.photosBucket ?? DEFAULT_SIM_R2_BUCKETS.photos;
  const backups = opts.backupsBucket ?? DEFAULT_SIM_R2_BUCKETS.backups;
  const trajectories = opts.trajectoriesBucket ?? DEFAULT_SIM_R2_BUCKETS.trajectories;

  return {
    SIMULATION_MODE: "1",
    NETWORK_EMULATE: "1",
    MARKETING_EMULATE: "1",
    NETWORK_EXTERNAL_FALLBACK_LIVE: "1",
    OTP_PROVIDER: "twilio",
    PHOTO_STORAGE: "r2",
    JUDGE_PROVIDER: "surplus",
    JUDGE_MODEL: "gpt-6-luna",
    NETWORK_CLOUD_AUTH_MODE: "staging-local",
    PLATFORM_ENV: "dev",
    MARKETING_ENV: "dev",
    NETWORK_ENV: "dev",
    MOCK_SERVICES_URL: base,
    MARKETING_MOCK_BASE_URL: base,
    MARKETING_MOCK_LLM: "1",
    NETWORK_EXTERNAL_FALLBACK: "1",

    // LLMs (Surplus Intelligence + OpenAI fallback + opt-in Self-Hosted OpenAI-compat)
    SURPLUS_BASE_URL: `${base}/llm/surplus/v1`,
    SURPLUS_API_KEY: opts.surplusApiKey ?? "sim-surplus-api-key",
    OPENAI_BASE_URL: `${base}/llm/openai/v1`,
    OPENAI_API_KEY: opts.openaiApiKey ?? "sim-openai-api-key",
    SELF_HOSTED_LLM_BASE_URL: `${base}/llm/openai/v1`,
    LLM_SELF_HOSTED_BASE_URL: `${base}/llm/openai/v1`,
    SELF_HOSTED_LLM_API_KEY: "sim-self-hosted-llm-key",

    // Cloudflare Workers AI (Clef / Clef-Flash)
    CLOUDFLARE_AI_BASE_URL: `${base}/cf/client/v4`,
    CLOUDFLARE_AI_TOKEN: "sim-cloudflare-ai-token",
    CLOUDFLARE_ACCOUNT_ID: "sim-cf-account-0001",

    // Cloudflare Turnstile (verify + widget script)
    TURNSTILE_VERIFY_URL: `${base}/turnstile/v0/siteverify`,
    TURNSTILE_SCRIPT_URL: `${base}/turnstile/v0/api.js`,
    TURNSTILE_SECRET_KEY: opts.turnstileSecret ?? "sim-turnstile-secret-key",
    TURNSTILE_SITE_KEY: "sim-turnstile-site-key",

    // Cloudflare Access (Observatory Staff JWKS)
    OBSERVATORY_CF_ACCESS_TEAM: opts.cfAccessTeam ?? "twin-team",
    OBSERVATORY_CF_ACCESS_AUD: opts.cfAccessAud ?? "twin-observatory-aud-tag",
    OBSERVATORY_CF_ACCESS_CERTS_URL: `${base}/cf-access/cdn-cgi/access/certs`,

    // Observatory Offline Map Tiles
    OBSERVATORY_TILE_URL: `${base}/tiles/{z}/{x}/{y}.png`,

    // Cloudflare R2 / S3 (3 isolated buckets)
    S3_ENDPOINT: r2Endpoint,
    R2_ENDPOINT: r2Endpoint,
    R2_BUCKET: photos.bucket,
    R2_ACCESS_KEY_ID: photos.accessKeyId,
    R2_SECRET_ACCESS_KEY: photos.secretAccessKey,

    BACKUP_R2_ENDPOINT: r2Endpoint,
    BACKUP_R2_BUCKET: backups.bucket,
    BACKUP_R2_ACCESS_KEY_ID: backups.accessKeyId,
    BACKUP_R2_SECRET_ACCESS_KEY: backups.secretAccessKey,

    TRAJECTORY_R2_ENDPOINT: r2Endpoint,
    TRAJECTORY_R2_BUCKET: trajectories.bucket,
    TRAJECTORY_R2_ACCESS_KEY_ID: trajectories.accessKeyId,
    TRAJECTORY_R2_SECRET_ACCESS_KEY: trajectories.secretAccessKey,

    // Messaging & OTP (Blooio v4 + Twilio Verify/SMS/Voice/Lookup)
    BLOOIO_API_BASE: `${base}/blooio/v4`,
    BLOOIO_API_KEY: opts.blooioApiKey ?? "sim-blooio-api-key",
    BLOOIO_WEBHOOK_SECRET: "sim-blooio-webhook-secret-32bytes!",
    BLOOIO_FROM: "+14155550100",
    BLOOIO_PHONE_NUMBER: "+14155550100",

    TWILIO_VERIFY_BASE_URL: `${base}/twilio/verify`,
    TWILIO_ACCOUNT_SID: "ACSIM0000000000000000000000000001",
    TWILIO_AUTH_TOKEN: "sim-twilio-auth-token",
    TWILIO_VERIFY_SERVICE_SID: "VASIM0000000000000000000000000001",
    TWILIO_FROM_NUMBER: "+14155550100",

    // Eliza Cloud (SSO, Delivery, Calendar Free/Busy, Profile Review)
    NETWORK_CLOUD_DELIVERY_ORIGIN: cloudOrigin,
    NETWORK_CLOUD_AUTH_LOGIN_ORIGIN: cloudOrigin,
    NETWORK_CLOUD_AUTH_API_ORIGIN: cloudOrigin,
    SERVICE_TURN_SECRET: serviceSecret,
    NETWORK_CALENDAR_FREE_BUSY_SECRET: calendarSecret,
    NETWORK_CLOUD_AUTH_SERVER_TOKEN: stagingServerToken,

    // Venues (Google Places New + Yelp Fusion v3 + Yelp MCP)
    GOOGLE_PLACES_BASE_URL: `${base}/google/places/v1`,
    GOOGLE_PLACES_API_KEY: "sim-google-places-api-key",
    YELP_API_BASE_URL: `${base}/venues/yelp/v3`,
    YELP_API_KEY: "sim-yelp-api-key",
    YELP_MCP_URL: `${base}/mcp/yelp`,
    YELP_MCP_API_KEY: "sim-yelp-mcp-key",
    YELP_MCP_USE_MOCK: "1",

    // Events & Municipal Open Data
    LUMA_API_BASE_URL: `${base}/events/luma`,
    LUMA_WEB_BASE_URL: `${base}/web/luma`,
    LUMA_API_KEY: "sim-luma-api-key",
    LUMA_WEBHOOK_SECRET: "sim-luma-webhook-secret-32bytes!!",
    MEETUP_GRAPHQL_URL: `${base}/events/meetup/gql-ext`,
    MEETUP_OAUTH_ACCESS_TOKEN: "sim-meetup-oauth-token",
    EVENTBRITE_API_BASE_URL: `${base}/events/eventbrite`,
    EVENTBRITE_WEB_BASE_URL: `${base}/web/eventbrite`,
    EVENTBRITE_API_TOKEN: "sim-eventbrite-token",
    EVENTBRITE_ORG_ID: "sim-eb-org-1",
    PARTIFUL_WEB_BASE_URL: `${base}/web/partiful`,
    PUBLIC_EVENTS_FEED_URL: `${base}/public-events/nyc-parks.json`,
    MUNICIPAL_OPENDATA_BASE_URL: `${base}/municipal`,

    // Career, ATS, Jobs & Local Gig Marketplaces
    ATS_GREENHOUSE_BASE_URL: `${base}/ats/greenhouse`,
    ATS_LEVER_BASE_URL: `${base}/ats/lever`,
    ATS_ASHBY_BASE_URL: `${base}/ats/ashby`,
    INDEED_MCP_URL: `${base}/mcp/jobs`,
    INDEED_MCP_TOKEN: "sim-indeed-mcp-token",
    ADZUNA_API_BASE_URL: `${base}/jobs/adzuna`,
    ADZUNA_APP_ID: "sim-adzuna-app-id",
    ADZUNA_APP_KEY: "sim-adzuna-app-key",
    HN_ALGOLIA_BASE_URL: `${base}/discovery/hn`,
    TASKRABBIT_API_BASE_URL: `${base}/exchange/taskrabbit/v1`,
    TASKRABBIT_API_TOKEN: "sim-taskrabbit-token",
    THUMBTACK_API_BASE_URL: `${base}/exchange/thumbtack/v1`,
    THUMBTACK_API_TOKEN: "sim-thumbtack-token",
    UPWORK_API_BASE_URL: `${base}/exchange/upwork`,
    UPWORK_API_TOKEN: "sim-upwork-token",
    YC_API_BASE_URL: `${base}/jobs/yc`,
    YC_API_TOKEN: "sim-yc-token",
    GITHUB_API_BASE_URL: `${base}/discovery/github`,
    GITHUB_TOKEN: "sim-github-token",
    RENTAHUMAN_API_BASE_URL: `${base}/ops/rentahuman/api/mcp`,
    RENTAHUMAN_API_KEY: "sim-rentahuman-api-key",

    // Marketing Email, Gmail Web, Ops, Print, Video, Devices, Ads, Payouts, Outreach
    MARKETING_GMAIL_BASE_URL: `${base}/gmail`,
    SMTP_RELAY_URL: `${base}/email/smtp/send`,
    RESEND_API_KEY: "sim-resend-api-key",
    RESEND_WEBHOOK_SECRET: "whsec_sim_resend_webhook_secret",
    SENDGRID_WEBHOOK_SECRET: "sim-sendgrid-webhook-secret",
    ELEVENLABS_API_KEY: "sim-elevenlabs-api-key",
    HEDRA_API_KEY: "sim-hedra-api-key",
    HEYGEN_API_KEY: "sim-heygen-api-key",
    KLING_API_KEY: "sim-kling-api-key",
    KLING_ACCESS_KEY: "sim-kling-access-key",
    KLING_SECRET_KEY: "sim-kling-secret-key",
    RUNWAY_API_KEY: "sim-runway-api-key",
    RUNWAYML_API_SECRET: "sim-runway-api-secret",
    LOB_API_KEY: "sim-lob-api-key",
    PRINTFUL_API_KEY: "sim-printful-api-key",
    FOUROVER_API_KEY: "sim-fourover-api-key",
    FOUROVER_PUBLIC_KEY: "sim-fourover-public-key",
    FOUROVER_PRIVATE_KEY: "sim-fourover-private-key",
    MARKETING_WEBHOOK_SECRET: "sim-marketing-webhook-secret",
    MARKETING_UNSUBSCRIBE_SECRET: "sim-marketing-unsubscribe-secret",
    MARKETING_ATTRIBUTION_SECRET: "sim-marketing-attribution-secret",
    MARKETING_ATTRIBUTION_TOKEN: "sim-marketing-attribution-token",
    APOLLO_API_KEY: "sim-apollo-api-key",
    DUB_API_KEY: "sim-dub-api-key",
    DUB_WEBHOOK_SECRET: "sim-dub-webhook-secret",
    STRIPE_SECRET_KEY: "sk_test_sim_stripe_secret_key",
    STRIPE_WEBHOOK_SECRET: "whsec_sim_stripe_webhook_secret",
    TREMENDOUS_API_KEY: "sim-tremendous-api-key",
    TREMENDOUS_WEBHOOK_SECRET: "sim-tremendous-webhook-secret",
    META_ADS_ACCESS_TOKEN: "sim-meta-ads-token",
    META_ADS_ACCOUNT_ID: "100001",
    META_PIXEL_ID: "sim-meta-pixel-1",
    GOOGLE_ADS_ACCESS_TOKEN: "sim-google-ads-token",
    GOOGLE_ADS_CUSTOMER_ID: "200002",
    GOOGLE_ADS_DEVELOPER_TOKEN: "sim-google-ads-dev-token",
    TIKTOK_ADS_ACCESS_TOKEN: "sim-tiktok-ads-token",
    TIKTOK_ADS_ADVERTISER_ID: "300003",
    REDDIT_ADS_ACCESS_TOKEN: "sim-reddit-ads-token",
    REDDIT_ADS_ACCOUNT_ID: "400004",
    X_ADS_ACCESS_TOKEN: "sim-x-ads-token",
    X_ADS_ACCOUNT_ID: "500005",
    FOUROVER_ENDPOINT: `${base}/ops/fourover/orders`,
    MARKETING_WDA_URL: `${base}/wda`,
    MARKETING_ADB_MOCK_URL: `${base}/wda/adb`,

    // Work-Comms (Work-Intro Email + Video Meetings / Daily.co)
    WORK_EMAIL_API_URL: `${base}/work-comms/work-email`,
    WORK_EMAIL_API_KEY: "sim-work-email-api-key",
    WORK_EMAIL_WEBHOOK_SECRET: "sim-work-email-webhook-secret-32b",
    VIDEO_MEETING_API_URL: `${base}/work-comms/video`,
    VIDEO_MEETING_API_KEY: "sim-video-meeting-api-key",

    // Webhooks, Heartbeats & Telemetry Sinks
    ALERT_WEBHOOK_URL: `${base}/webhooks-sink/ops/alert`,
    OPS_HEARTBEAT_URL: `${base}/webhooks-sink/ops/heartbeat`,
    BACKUP_HEARTBEAT_URL: `${base}/webhooks-sink/backup/heartbeat`,
    MARKETING_ATTRIBUTION_URL: `${base}/webhooks-sink/marketing/attribution`,
    TELEMETRY_SINK_URL: `${base}/telemetry-sink`,

    // Additional Video Ops Twins (Runway / HeyGen)
    RUNWAY_API_BASE_URL: `${base}/ops/runway`,
    HEYGEN_API_BASE_URL: `${base}/ops/heygen`,

    // Autonomous Corporation Digital Twins (All 9 Corp Services + Native Provider Endpoints)
    CORP_VIDEO_AVATAR_BASE_URL: `${base}/mock/corp/video-avatar`,
    CORP_SPONSORSHIP_BASE_URL: `${base}/mock/corp/sponsorship`,
    CORP_COMPUTE_POOL_BASE_URL: `${base}/mock/corp/compute-pool`,
    CORP_MISSIONS_BASE_URL: `${base}/mock/corp/missions`,
    CORP_EVOLUTION_BASE_URL: `${base}/mock/corp/evolution`,
    CORP_TREASURY_BASE_URL: `${base}/mock/corp/treasury`,
    CORP_DEMAND_EXCHANGE_BASE_URL: `${base}/mock/corp/demand-exchange`,
    CORP_CHANNELS_BASE_URL: `${base}/mock/corp/channels`,
    CORP_GPU_BASE_URL: `${base}/mock/corp/gpu`,
    CORP_GITHUB_BASE_URL: `${base}/mock/corp/github`,
    CORP_GPU_GITHUB_BASE_URL: `${base}/mock/corp/gpu`,

    LIVEKIT_URL: `${base}/mock/corp/video-avatar`,
    LIVEKIT_API_KEY: "sim-livekit-api-key",
    LIVEKIT_API_SECRET: "sim-livekit-api-secret",
    SIMLI_API_BASE_URL: `${base}/mock/corp/video-avatar`,
    SIMLI_API_KEY: "sim-simli-api-key",
    TAVUS_API_BASE_URL: `${base}/mock/corp/video-avatar`,
    TAVUS_API_KEY: "sim-tavus-api-key",
    RECALL_API_BASE_URL: `${base}/mock/corp/video-avatar`,
    RECALL_API_KEY: "sim-recall-api-key",
    MERCURY_API_BASE_URL: `${base}/mock/corp/treasury`,
    MERCURY_API_TOKEN: "sim-mercury-api-token",
    RUNPOD_API_BASE_URL: `${base}/mock/corp/gpu`,
    RUNPOD_API_KEY: "sim-runpod-api-key",
    LAMBDA_API_BASE_URL: `${base}/mock/corp/gpu`,
    LAMBDA_API_KEY: "sim-lambda-api-key",
    HETZNER_CLOUD_API_BASE_URL: `${base}/mock/corp/gpu`,
    HETZNER_CLOUD_API_TOKEN: "sim-hetzner-api-token",
    WHATSAPP_API_BASE_URL: `${base}/mock/corp/channels/whatsapp`,
    WHATSAPP_ACCESS_TOKEN: "sim-whatsapp-access-token",
    TELEGRAM_API_BASE_URL: `${base}/mock/corp/channels/telegram`,
    TELEGRAM_BOT_TOKEN: "sim-telegram-bot-token",
    AGE_ASSURANCE_BASE_URL: `${base}/mock/age-assurance`,

    ...(opts.extra ?? {}),
  };
}
