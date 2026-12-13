import { createHash, X509Certificate } from "node:crypto";
import { readdirSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import {
  assertNoSecrets,
  auditExternalServices,
  captureExchange,
  diffShapes,
  extractShape,
  manifestStatus,
  readManifest,
  verifyEmulatorParity,
} from "../../tools/vibestack/vibestack/emulate/index.ts";
import { AccessVerifier } from "../../apps/observatory/src/staff.ts";
import { webhookPoster } from "../../deploy/backend/ops.ts";
import { assertBucketPrivate } from "../../deploy/backup/lib.ts";
import {
  BlooioAdapter,
  BlooioClient,
  CONVERSATION_WAIT_CODES,
  isAllowedMediaUrl,
  NUMBER_BLOCK_CODES,
  parseBlooioWebhook,
  verifyBlooioSignature,
} from "../../packages/blooio/src/index.ts";
import { SimClock } from "../../packages/core/src/clock.ts";
import {
  dispatchLumaCreateEvent,
  dispatchLumaUpdateGuestStatus,
  dispatchMeetupCreateEvent,
  dispatchMeetupPollRsvps,
  buildMeetupPollRsvpsRequest,
  normalizeLumaWebhookEvent,
  verifyLumaProviderWebhookSignature,
  verifyLumaWebhookSignature,
  type ExternalEventDraft,
} from "../../packages/core/src/externalEvents.ts";
import {
  publicEventScanMaxBytes,
  publicEventScanResponseAllowed,
} from "../../packages/core/src/generated/publicEventCatalog.ts";
import {
  defaultLLM,
  endpointsFor,
  judgeLLM,
  LLMError,
  OpenAILLM,
  type FallbackInfo,
  type ResponseInfo,
} from "../../packages/core/src/llm.ts";
import { ObjectStore } from "../../packages/core/src/runtime/object-store.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import {
  DELIVER_PATH,
  TURN_PATH,
  type NetworkRouteAuthorityV1,
  type TurnRequest,
} from "../../packages/core/src/svc/contract.ts";
import {
  PROFILE_REVIEW_DISCONNECT_PROOF_PATH,
  parseProfileReviewDisconnectProof,
  type ProfileReviewDisconnectRequest,
} from "../../packages/core/src/svc/profile-review-disconnect.ts";
import {
  PROFILE_REVIEW_OWNER_PATH,
  parseProfileReviewOwnerProof,
  type ProfileReviewOwnerRequest,
} from "../../packages/core/src/svc/profile-review-owner.ts";
import {
  PROFILE_REVIEW_SOURCE_PATH,
  parseProfileReviewSourceProof,
  type ProfileReviewSourceRequest,
} from "../../packages/core/src/svc/profile-review-source.ts";
import {
  PROFILE_REVIEW_WITHDRAWAL_PROOF_PATH,
  parseProfileReviewWithdrawalProof,
  type ProfileReviewWithdrawalRequest,
} from "../../packages/core/src/svc/profile-review-withdrawal.ts";
import { svcVerify } from "../../packages/core/src/svc/svc-auth.ts";
import { parseDeepVerdict } from "../../packages/engine/src/judgeDeep.ts";
import { parseScreenVerdict } from "../../packages/engine/src/judgeScreen.ts";
import { clefRun, WorkersAIClefRater } from "../../packages/engine/src/packs/dating/clef.ts";
import { clefRelayClassifierFromEnv } from "../../packages/engine/src/relayClef.ts";
import { modelReviewJudge, type ReviewPacket } from "../../packages/engine/src/reviewJudge.ts";
import { calendarSchedulingBridgeFromEnv } from "../../packages/network/service/calendar-scheduling.ts";
import { CloudChannelAdapter } from "../../packages/network/service/cloud-channel.ts";
import { importPublicEvents } from "../../packages/network/service/import-public-events.ts";
import { readLumaGuest } from "../../packages/network/service/luma-guest.ts";
import { fetchMediaCapped } from "../../packages/network/service/photoIntake.ts";
import { profileReviewProofTransport } from "../../packages/network/service/profile-review-proof-transport.ts";
import { APPS } from "../../packages/platform/src/apps.ts";
import { createPublicApi } from "../../packages/platform/src/api.ts";
import { productionCloudDelegation } from "../../packages/platform/src/cloud-delegation.ts";
import { BlooioOtpProvider, TwilioVerifyProvider } from "../../packages/platform/src/otp.ts";
import { photoScreenFromEnv } from "../../packages/platform/src/photo-screen.ts";
import { R2PhotoStorage } from "../../packages/platform/src/photos.ts";
import { MemoryPeopleStore } from "../../packages/platform/src/store.ts";
import { CloudflareTurnstile, turnstileFromEnv } from "../../packages/platform/src/turnstile.ts";
import {
  GOOGLE_PLACES_NEW_FIELD_MASK,
  GooglePlacesNewVenueProvider,
  GooglePlacesProvider,
  YelpFusionProvider,
  YelpMcpVenueProvider,
} from "../../packages/platform/src/venue-provider.ts";
import {
  EventbriteEventsProvider,
  LumaEventsProvider,
  MeetupEventsProvider,
  PartifulMemberEventsProvider,
} from "../../packages/platform/src/external-recs/events.ts";
import {
  GithubPublicTalentProvider,
  HnHiringProvider,
  HnSeekingWorkProvider,
  IndeedMcpJobsProvider,
  PublicAtsJobsProvider,
  RentAHumanBountiesProvider,
  TaskRabbitThumbtackGigProvider,
  UpworkGigProvider,
  YcCofounderAndStartupProvider,
} from "../../packages/platform/src/external-recs/career.ts";
import { MunicipalOpenDataProvider } from "../../packages/platform/src/external-recs/municipal.ts";
import { dropDb, migratedDb, pgAvailable } from "../../packages/platform/test/pg.ts";
import { registerS3Bucket, startMockServices } from "../../packages/mock-services/src/index.ts";
import { createPresignedSigV4Url, createTwinServer, TrafficRecorder, TwinFleet } from "./index.ts";

const START_MS = Date.UTC(2026, 10, 15, 16, 0, 0);

async function withProcessEnv<T>(patch: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(patch)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const SAMPLE_DRAFT: ExternalEventDraft = {
  id: "evt_draft_twin_1",
  city: "nyc",
  platform: "luma",
  source: "official_api",
  title: "Neighborhood Coffee Walk",
  description: "Casual afternoon walk and coffee chat for adults who enjoy books and local cafes.",
  venueName: "Twin Roasters Coffee",
  venueAddress: "112 MacDougal St, New York, NY 10012",
  arrivalLandmark: "By the front espresso window",
  anchorFirstName: "Alex",
  interest: "coffee and books",
  timezone: "America/New_York",
  startIso: "2026-11-20T18:00:00.000Z",
  endIso: "2026-11-20T20:00:00.000Z",
  isPublicVenue: true,
  venueWalkInCapacity: 10,
  confirmedNetworkAnchors: 1,
  confirmedNetworkTotal: 2,
  targetRoomSize: 6,
  reviewApproved: true,
  humanReviewApproved: true,
  allParticipantsAdult: true,
  hideGuestList: true,
  approvalRequired: true,
  externalCrowdDisclosed: true,
};

const SAMPLE_REVIEW_PACKET = (rubric: "adult" | "minor"): ReviewPacket => ({
  app: "friends",
  networkId: "friends-nyc",
  oppId: "opp_twin_1",
  revision: 1,
  deadline: START_MS + 3_600_000,
  origin: "scheduled",
  kind: "intro",
  category: "friends",
  lane: "Friend",
  objective: "Coffee chat between two neighbors who like indie bookstores.",
  score: 0.88,
  components: { fit: 0.9 },
  exploration: false,
  rubric,
  roster: [
    { ref: "P1", role: "requester", firstName: "Maya", age: rubric === "minor" ? 16 : 28, minor: rubric === "minor", told: "Someone nearby who likes indie bookstores." },
    { ref: "P2", role: "participant", firstName: "Sam", age: rubric === "minor" ? 17 : 29, minor: rubric === "minor", told: "Someone nearby who likes indie bookstores." },
  ],
  ageFacts: {
    rosterHasMinor: rubric === "minor",
    youngest: rubric === "minor" ? 16 : 28,
    oldest: rubric === "minor" ? 17 : 29,
    codeChecks: rubric === "minor" ? ["teen_age_rule", "teen_place_all_ages", "teen_daytime_10_19"] : [],
  },
  plan: {
    activity: "Coffee and bookstore browse",
    place: { name: "Twin Page Bookstore Cafe", area: "East Village" },
    start: START_MS + 86_400_000,
    end: START_MS + 90_000_000,
    probeDeadline: START_MS + 43_200_000,
    quorum: 2,
    maxSeats: 2,
  },
  probes: [
    { ref: "P1", text: "Want to grab coffee near East Village?", reveal: { text: "You're meeting Sam at Twin Page Bookstore Cafe." } },
    { ref: "P2", text: "Want to grab coffee near East Village?", reveal: { text: "You're meeting Maya at Twin Page Bookstore Cafe." } },
  ],
  replacements: [],
  basePacketHash: "a".repeat(64),
  packetHash: "b".repeat(64),
});

test("emulators/manifest.json passes readManifest, manifestStatus, and auditExternalServices", () => {
  const repoRoot = path.resolve(import.meta.dirname, "..", "..");
  const manifest = readManifest(repoRoot);
  const status = manifestStatus(repoRoot);

  expect(status.exists).toBe(true);
  expect(status.summary.stale).toBe(0);
  expect(status.entries.length).toBeGreaterThanOrEqual(30);

  const registeredFiles = new Set(manifest.entries.flatMap((e) => e.files));
  const twinFiles = readdirSync(path.join(repoRoot, "test/twins/services"))
    .filter((f) => f.endsWith(".ts"))
    .map((f) => `test/twins/services/${f}`);
  const mockFiles = readdirSync(path.join(repoRoot, "packages/mock-services/src/services"))
    .filter((f) => f.endsWith(".ts"))
    .map((f) => `packages/mock-services/src/services/${f}`);

  for (const file of [...twinFiles, ...mockFiles]) {
    expect(registeredFiles.has(file)).toBe(true);
  }
  for (const entry of status.entries) {
    expect(entry.missingFiles).toEqual([]);
    expect(entry.contractHash).toBe(entry.currentContractHash);
    expect(entry.contractHash).toMatch(/^[a-f0-9]{64}$/);
  }

  const audit = auditExternalServices(repoRoot);
  expect(audit.uncovered).toEqual([]);
  expect(audit.ok).toBe(true);
});

describe("External Service Digital Twin Fleet contract fidelity", () => {
  let clock: SimClock;
  let fleet: TwinFleet;

  const devEnv = (): Record<string, string> => ({ PLATFORM_ENV: "dev", ...fleet.env() });

  beforeAll(async () => {
    clock = new SimClock(START_MS);
    fleet = await TwinFleet.start({ clock });
  });

  afterAll(async () => {
    await fleet.stop();
  });

  beforeEach(async () => {
    await fleet.reset();
  });

  test("TwinFleet exposes complete env(), records traffic, injects deterministic faults, and isolates state on reset()", async () => {
    const env = fleet.env();
    expect(env.BLOOIO_API_BASE).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v4$/);
    expect(env.TWILIO_VERIFY_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(env.TURNSTILE_VERIFY_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/turnstile\/v0\/siteverify$/);
    expect(env.SURPLUS_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    expect(env.OPENAI_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    expect(env.CLOUDFLARE_AI_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/client\/v4$/);
    expect(env.R2_ENDPOINT).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(env.GOOGLE_PLACES_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    expect(env.YELP_API_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v3$/);
    expect(env.YELP_MCP_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(env.LUMA_API_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(env.MEETUP_GRAPHQL_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/gql-ext$/);
    expect(env.NETWORK_CLOUD_DELIVERY_ORIGIN).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(env.PUBLIC_EVENTS_FEED_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/resource\/w3wp-dpdi\.json$/);
    expect(env.MUNICIPAL_OPENDATA_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/municipal$/);
    expect(env.OBSERVATORY_CF_ACCESS_CERTS_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cdn-cgi\/access\/certs$/);
    expect(env.BACKUP_HEARTBEAT_URL).toMatch(/^https:\/\/127\.0\.0\.1:\d+\/backup\/heartbeat$/);
    expect(env.LUMA_WEB_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/web\/luma$/);
    expect(env.EVENTBRITE_API_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/events\/eventbrite$/);
    expect(env.EVENTBRITE_WEB_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/web\/eventbrite$/);
    expect(env.PARTIFUL_WEB_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/web\/partiful$/);
    expect(env.ATS_GREENHOUSE_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/ats\/greenhouse$/);
    expect(env.ATS_LEVER_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/ats\/lever$/);
    expect(env.ATS_ASHBY_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/ats\/ashby$/);
    expect(env.INDEED_MCP_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/jobs$/);
    expect(env.ADZUNA_API_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/jobs\/adzuna$/);
    expect(env.HN_ALGOLIA_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/discovery\/hn$/);
    expect(env.TASKRABBIT_API_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/exchange\/taskrabbit\/v1$/);
    expect(env.THUMBTACK_API_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/exchange\/thumbtack\/v2$/);
    expect(env.PLATFORM_ENV).toBe("dev");
    expect(env.OTP_PROVIDER).toBe("twilio");
    expect(env.NETWORK_CLOUD_AUTH_MODE).toBe("staging-local");
    expect(env.NETWORK_CLOUD_AUTH_API_ORIGIN).toBe(fleet.elizaCloud.origin);
    expect(env.NETWORK_CLOUD_AUTH_LOGIN_ORIGIN).toBe(fleet.elizaCloud.origin);
    expect(env.YELP_MCP_API_KEY).toBe(fleet.venues.yelpApiKey);
    expect(env.TELEMETRY_SINK_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/telemetry\/sink$/);
    expect(env.WORK_EMAIL_API_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/work-email$/);
    expect(env.VIDEO_MEETING_API_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/video$/);
    expect(env.NODE_EXTRA_CA_CERTS).toBe(fleet.tls.caCertPath);

    const futureMs = clock.now() + 60_000;
    fleet.fault("webhooks-sink", { path: "/ops/heartbeat", status: 429, retryAfterDateMs: futureMs, times: 1 });
    const r1 = await fetch(fleet.webhooksSink.opsHeartbeatUrl);
    expect(r1.status).toBe(429);
    expect(r1.headers.get("retry-after")).toBe(new Date(futureMs).toUTCString());

    fleet.fault("webhooks-sink", { path: "/ops/heartbeat", malformedJson: "{broken", times: 1 });
    const r2 = await fetch(fleet.webhooksSink.opsHeartbeatUrl);
    expect(r2.status).toBe(200);
    expect(await r2.text()).toBe("{broken");

    const r3 = await fetch(fleet.webhooksSink.opsHeartbeatUrl);
    expect(r3.status).toBe(204);
    expect(fleet.webhooksSink.opsHeartbeats).toHaveLength(1);
    expect(fleet.traffic("webhooks-sink").length).toBeGreaterThanOrEqual(3);

    await fleet.reset();
    expect(fleet.webhooksSink.opsHeartbeats).toHaveLength(0);
    expect(fleet.traffic()).toHaveLength(0);
  });

  test("Blooio v4 twin via BlooioClient, BlooioAdapter, BlooioOtpProvider, webhooks, and dev loopback media fetch", async () => {
    const env = devEnv();
    const badClient = new BlooioClient({ apiKey: "wrong-key", env });
    await expect(badClient.getMe()).rejects.toMatchObject({ status: 401 });
    await expect(badClient.send({ to: "+15551112222", text: "hi", idempotencyKey: "k-auth" })).rejects.toMatchObject({
      failure: "auth",
      status: 401,
    });

    const client = new BlooioClient({ apiKey: fleet.blooio.apiKey, env });
    const adapter = new BlooioAdapter(client, fleet.blooio.defaultLine);

    const me = await client.getMe();
    expect(me.valid).toBe(true);
    expect(me.organization_id).toBe(fleet.blooio.organizationId);
    const numbers = await client.listNumbers();
    expect(numbers[0]?.phone_number).toBe(fleet.blooio.defaultLine);
    const channels = await client.listChannels();
    expect(channels.data.length).toBeGreaterThan(0);
    await expect(client.getChannelCapabilities(fleet.blooio.defaultLine)).resolves.toBeTruthy();
    await expect(client.getChannelSettings(fleet.blooio.defaultLine)).resolves.toBeTruthy();
    await expect(client.listWebhooks()).resolves.toMatchObject({ data: [] });
    await expect(client.listWebhookVersions()).resolves.toMatchObject({ data: ["2026-10-01", "2026-09-01"] });

    const first = await adapter.send({ to: "+15552223333", text: "hello there", idempotencyKey: "idem-1" });
    expect(first.replayed).toBe(false);
    expect(first.status).toBe("queued");

    const replay = await adapter.send({ to: "+15552223333", text: "hello there", idempotencyKey: "idem-1" });
    expect(replay.replayed).toBe(true);
    expect(replay.providerMessageId).toBe(first.providerMessageId);

    await expect(
      adapter.send({ to: "+15552223333", text: "different body", idempotencyKey: "idem-1" }),
    ).rejects.toMatchObject({ status: 409, failure: "invalid" });

    const grp = await adapter.send({ to: "chat:grp_abc123", text: "group ping", idempotencyKey: "idem-grp" });
    expect(grp.chatId).toBe("grp_abc123");
    await adapter.startTyping("grp_abc123");
    await adapter.stopTyping("grp_abc123");
    await adapter.markRead("grp_abc123");
    expect(fleet.blooio.typingEvents.map((e) => e.action)).toEqual(["started", "stopped"]);
    expect(fleet.blooio.readReceipts).toHaveLength(1);

    const beforeStatus = (await client.getMessageStatus(first.chatId!, first.providerMessageId)) as { data: { status: string } };
    expect(beforeStatus.data.status).toBe("queued");
    await fleet.blooio.advanceMessageStatus(first.providerMessageId, "delivered");
    const afterStatus = (await client.getMessageStatus(first.chatId!, first.providerMessageId)) as { data: { status: string } };
    expect(afterStatus.data.status).toBe("delivered");

    for (const code of CONVERSATION_WAIT_CODES) {
      fleet.blooio.setSendError("+15553330001", { status: 422, code, times: 1 });
      await expect(
        adapter.send({ to: "+15553330001", text: "ping", idempotencyKey: `wait-${code}` }),
      ).rejects.toMatchObject({ failure: "await_recipient", code });
    }

    for (const code of NUMBER_BLOCK_CODES) {
      fleet.blooio.setSendError("+15553330002", { status: 403, code, times: 1 });
      await expect(
        adapter.send({ to: "+15553330002", text: "ping", idempotencyKey: `block-${code}` }),
      ).rejects.toMatchObject({ failure: "blocked", code });
    }

    fleet.blooio.setSendError("+15553330003", { status: 429, retryAfterSec: 12, times: 1 });
    await expect(
      adapter.send({ to: "+15553330003", text: "ping", idempotencyKey: "rl-with-ra" }),
    ).rejects.toMatchObject({ failure: "retryable", status: 429, retryAfterMs: 12_000 });

    fleet.blooio.setSendError("+15553330003", { status: 429, times: 1 });
    await expect(
      adapter.send({ to: "+15553330003", text: "ping", idempotencyKey: "rl-no-ra" }),
    ).rejects.toMatchObject({ failure: "blocked", status: 429 });

    fleet.blooio.setSendError("+15553330003", { status: 503, message: "no active number available", times: 1 });
    await expect(
      adapter.send({ to: "+15553330003", text: "ping", idempotencyKey: "err-503" }),
    ).rejects.toMatchObject({ failure: "retryable", status: 503 });

    const blooioOtp = new BlooioOtpProvider({ ...env, OTP_PROVIDER: "blooio" });
    const otpSent = await blooioOtp.send("+15554445555", APPS.ntwrk);
    expect(otpSent.code).toMatch(/^\d{6}$/);
    expect(otpSent.ref).toMatch(/^msg_twin_/);

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const hosted = fleet.blooio.hostMedia("photo-1.png", pngBytes, "image/png");
    expect(isAllowedMediaUrl(hosted.httpUrl, env)).toBe(true);
    expect(isAllowedMediaUrl(hosted.httpsUrl!, env)).toBe(true);
    expect(isAllowedMediaUrl(hosted.httpUrl, { PLATFORM_ENV: "production" })).toBe(false);

    const nowSec = Math.floor(clock.now() / 1000);
    for (const version of ["2026-10-01", "2026-09-01", "v2"] as const) {
      const built = fleet.blooio.buildWebhook({
        version,
        type: "message.received",
        data: {
          message_id: `in_${version}`,
          sender: "+15556667777",
          text: "Hey!",
          protocol: "imessage",
          attachments: [{ url: hosted.httpUrl }],
        },
      });
      const sigOk = verifyBlooioSignature(fleet.blooio.webhookSecret, built.headers["x-blooio-signature"], built.rawBody, nowSec);
      expect(sigOk.ok).toBe(true);
      const parsed = parseBlooioWebhook(built.rawBody, clock.now(), env);
      expect(parsed).toMatchObject({ kind: "message", from: "+15556667777", text: "Hey!", mediaUrls: [hosted.httpUrl] });
      const parsedProd = parseBlooioWebhook(built.rawBody, clock.now(), { PLATFORM_ENV: "production" });
      expect(parsedProd).toMatchObject({ kind: "message", mediaUrls: [] });

      const sigBad = verifyBlooioSignature(fleet.blooio.webhookSecret, built.headers["x-blooio-signature"], `${built.rawBody} `, nowSec);
      expect(sigBad).toEqual({ ok: false, reason: "mismatch" });
    }

    expect(await fetchMediaCapped(hosted.httpUrl, 1024, env)).toEqual(pngBytes);
    expect(await fetchMediaCapped(hosted.httpsUrl!, 1024, env, fleet.tls.fetch)).toEqual(pngBytes);
    expect(await fetchMediaCapped(hosted.httpUrl, 1024, { PLATFORM_ENV: "staging" })).toBeUndefined();
  });

  test("Twilio Verify preflight returns only the authenticated service binding", async () => {
    const { accountSid, authToken, serviceSid, baseUrl } = fleet.twilioVerify;
    const read = (sid: string, token: string) =>
      fetch(`${baseUrl}/v2/Services/${sid}`, {
        redirect: "error",
        headers: { authorization: `Basic ${Buffer.from(`${accountSid}:${token}`).toString("base64")}` },
      });
    const response = await read(serviceSid, authToken);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sid: serviceSid, account_sid: accountSid });
    expect((await read("VA_OTHER", authToken)).status).toBe(404);
    expect((await read(serviceSid, "wrong")).status).toBe(401);
    expect(fleet.twilioVerify.verifications()).toEqual([]);
  });

  test("Twilio Verify v2 twin via TwilioVerifyProvider with TWILIO_VERIFY_BASE_URL: auth, 403/60204, 429, stateful check & cap", async () => {
    const env = { ...devEnv(), OTP_PROVIDER: "twilio" };

    const badProvider = new TwilioVerifyProvider({ ...env, TWILIO_AUTH_TOKEN: "wrong-token" });
    await expect(badProvider.send("+15551002000", APPS.ntwrk)).rejects.toThrow(/401/);

    fleet.twilioVerify.setRejectCustomFriendlyName(true);
    const providerWithCustom = new TwilioVerifyProvider(env);
    await expect(providerWithCustom.send("+15551002000", APPS.ntwrk)).rejects.toThrow(/403/);
    const lastTraffic = fleet.traffic("twilio-verify").at(-1);
    expect(JSON.parse(lastTraffic!.responseBodyText)).toMatchObject({ code: 60204, status: 403 });

    const providerNoCustom = new TwilioVerifyProvider({ ...env, TWILIO_VERIFY_CUSTOM_FRIENDLY_NAME: "0" });
    fleet.twilioVerify.setNextCode("246810");
    const sent = await providerNoCustom.send("+15551002000", APPS.ntwrk);
    expect(sent.ref).toMatch(/^VE/);

    expect(await providerNoCustom.check("+15551002000", "000000", sent.ref)).toBe(false);
    expect(await providerNoCustom.check("+15551002000", "246810", sent.ref)).toBe(true);
    expect(await providerNoCustom.check("+15551002000", "246810", sent.ref)).toBe(false);

    fleet.twilioVerify.setRejectCustomFriendlyName(false);
    fleet.twilioVerify.setNextCode("111222");
    const sent2 = await providerWithCustom.send("+15551002001", APPS.slop);
    for (let i = 0; i < 5; i++) {
      expect(await providerWithCustom.check("+15551002001", "999999", sent2.ref)).toBe(false);
    }
    expect(await providerWithCustom.check("+15551002001", "111222", sent2.ref)).toBe(false);
    expect(fleet.traffic("twilio-verify").at(-1)?.status).toBe(429);

    fleet.fault("twilio-verify", { path: `/v2/Services/${fleet.twilioVerify.serviceSid}/Verifications`, status: 429, times: 1 });
    await expect(providerWithCustom.send("+15551002002", APPS.friends)).rejects.toThrow(/429/);

    fleet.twilioVerify.setNextCode("654321");
    const ttlSent = await providerWithCustom.send("+15551002003", APPS.ntwrk);
    clock.advance(11 * 60_000);
    expect(await providerWithCustom.check("+15551002003", "654321", ttlSent.ref)).toBe(false);
    const expiredTraffic = fleet.traffic("twilio-verify").at(-1);
    expect(expiredTraffic?.status).toBe(404);
    expect(JSON.parse(expiredTraffic!.responseBodyText)).toMatchObject({ code: 20404, status: 404 });
    expect(fleet.twilioVerify.latestVerification("+15551002003")?.status).toBe("expired");
  });

  test("Turnstile twin via turnstileFromEnv and CloudflareTurnstile with TURNSTILE_VERIFY_URL", async () => {
    const env = devEnv();
    const defaultVerifier = turnstileFromEnv(env);
    expect(await defaultVerifier.verify("tok-default-1", "1.2.3.4", ["ntwrk.party"])).toBe(true);
    expect(await defaultVerifier.verify("tok-default-1", "1.2.3.4", ["ntwrk.party"])).toBe(false);
    expect(JSON.parse(fleet.traffic("turnstile").at(-1)!.responseBodyText)).toMatchObject({
      success: false,
      "error-codes": ["timeout-or-duplicate"],
    });

    fleet.turnstile.registerSite("secret-slop", { hostname: "slop.date", singleUse: true });

    const fromEnv = turnstileFromEnv({ ...env, TURNSTILE_SECRET_KEY: "secret-slop" });
    expect(fromEnv).toBeInstanceOf(CloudflareTurnstile);
    expect(await fromEnv.verify("tok-env-1", "1.2.3.4", ["slop.date"])).toBe(true);
    expect(await fromEnv.verify("tok-env-1", "1.2.3.4", ["slop.date"])).toBe(false);
    expect(await fromEnv.verify("tok-env-2", "1.2.3.4", ["ntwrk.party"])).toBe(false);

    const badSecretVerifier = turnstileFromEnv({ ...env, TURNSTILE_SECRET_KEY: "unknown-secret" });
    expect(await badSecretVerifier.verify("tok-3", "1.2.3.4", ["slop.date"])).toBe(false);

    const shortTimeoutVerifier = new CloudflareTurnstile("secret-slop", fetch, 300, fleet.turnstile.verifyUrl);
    fleet.turnstile.setMode("fail");
    expect(await shortTimeoutVerifier.verify("tok-4", "1.2.3.4", ["slop.date"])).toBe(false);

    fleet.turnstile.setMode("timeout");
    expect(await shortTimeoutVerifier.verify("tok-5", "1.2.3.4", ["slop.date"])).toBe(false);

    fleet.turnstile.setMode("pass");
    expect(env.TURNSTILE_SITE_KEY).toBe(fleet.turnstile.defaultSiteKey);
    expect(env.TURNSTILE_SCRIPT_URL).toBe(fleet.turnstile.scriptUrl);
    const scriptRes = await fetch(`${fleet.turnstile.scriptUrl}?render=explicit`);
    expect(scriptRes.status).toBe(200);
    expect(scriptRes.headers.get("content-type")).toContain("javascript");
    const scriptBody = await scriptRes.text();
    expect(scriptBody).toContain("window.turnstile");
    expect(scriptBody).toContain("data-turnstile-twin");

    const { turnstileScriptUrl } = await import("../../sites/sites.ts");
    expect(turnstileScriptUrl({ PLATFORM_ENV: "dev", TURNSTILE_SCRIPT_URL: fleet.turnstile.scriptUrl })).toBe(fleet.turnstile.scriptUrl);
    expect(turnstileScriptUrl({ PLATFORM_ENV: "production", TURNSTILE_SCRIPT_URL: fleet.turnstile.scriptUrl })).toBe("");
    expect(turnstileScriptUrl({ PLATFORM_ENV: "dev", TURNSTILE_SCRIPT_URL: "https://evil.example/turnstile/v0/api.js" })).toBe("");
  });

  test("LLM twin via defaultLLM(), judgeLLM(), OpenAILLM, and modelReviewJudge(): fallback, cache, regrow, quota, judges", async () => {
    const env = devEnv();
    const eps = endpointsFor("surplus", env);
    expect(eps).toHaveLength(2);

    const badLlm = new OpenAILLM("wrong-key", "gpt-6-luna", fleet.llm.surplusBaseUrl, { maxRetries: 0 });
    await expect(badLlm.chat([{ role: "user", content: "hi" }])).rejects.toMatchObject({ code: "http", detail: { status: 401 } });

    // defaultLLM() and judgeLLM() read process.env, not `env`. Pin every variable the loopback
    // policy reads, so an ambient deployed-looking value on the host (NODE_ENV=production, say)
    // cannot make resolveLlmBaseUrl() discard the twin URLs and send the twin keys to the live APIs.
    await withProcessEnv(
      {
        PLATFORM_ENV: env.PLATFORM_ENV,
        NODE_ENV: "test",
        MARKETING_ENV: undefined,
        NETWORK_ENV: undefined,
        LLM_SELF_HOSTED_ALLOWLIST: undefined,
        SURPLUS_BASE_URL: env.SURPLUS_BASE_URL,
        SURPLUS_API_KEY: env.SURPLUS_API_KEY,
        OPENAI_BASE_URL: env.OPENAI_BASE_URL,
        OPENAI_API_KEY: env.OPENAI_API_KEY,
        DEFAULT_LLM_PROVIDER: "surplus",
        DEFAULT_LLM_MODEL: "gpt-6-luna",
        JUDGE_PROVIDER: "surplus",
        JUDGE_MODEL: "gpt-6-luna",
      },
      async () => {
        // Fail before the first request, not after a live 401, if the twins are not what gets called.
        expect(endpointsFor("surplus").map((e) => e.baseUrl)).toEqual([fleet.llm.surplusBaseUrl, fleet.llm.openaiBaseUrl]);
        // The same twin URLs under a deployed environment resolve to the live hosts: the override is dev/test only.
        expect(
          endpointsFor("surplus", { ...env, PLATFORM_ENV: "production", NODE_ENV: "production" }).map((e) => new URL(e.baseUrl).hostname),
        ).toEqual(["api.surplusintelligence.ai", "api.openai.com"]);
        const fallbacks: FallbackInfo[] = [];
        const infos: ResponseInfo[] = [];
        const def = defaultLLM({
          retryBaseMs: 5,
          maxRetries: 2,
          onResponse: (i) => infos.push(i),
          onFallback: (f) => fallbacks.push(f),
        });

        await def.chat([{ role: "user", content: "first cached call" }], { promptCacheKey: "cache-k1", reasoningEffort: "low" });
        await def.chat([{ role: "user", content: "second cached call" }], { promptCacheKey: "cache-k1", reasoningEffort: "low" });
        expect(infos[0]!.usage.cacheWriteTokens).toBeGreaterThan(0);
        expect(infos[0]!.usage.cachedPromptTokens).toBe(0);
        expect(infos[0]!.usage.reasoningTokens).toBeGreaterThan(0);
        expect(infos[0]!.costMicro).toBeGreaterThan(0);
        expect(infos[1]!.usage.cachedPromptTokens).toBeGreaterThan(0);

        fleet.llm.setTruncateBelowMaxTokens(1000);
        const regrown = await def.chat([{ role: "user", content: "regrow test" }], { maxTokens: 400 });
        expect(regrown).toContain("Twin completion");
        expect(infos.at(-1)!.regrows).toBe(2);
        fleet.llm.setTruncateBelowMaxTokens(undefined);

        for (const fault of [
          { status: 503, times: 1 },
          { status: 408, times: 1 },
          { malformedJson: "<html>gateway error</html>", times: 1 },
          { tcpDrop: true, times: 1 },
        ]) {
          const beforeFb = fallbacks.length;
          fleet.fault("llm-surplus", fault);
          const out = await def.chat([{ role: "user", content: "fallback check" }]);
          expect(out).toContain("Twin completion");
          expect(fallbacks.length).toBe(beforeFb + 1);
          expect(infos.at(-1)!.baseUrl).toBe(fleet.llm.openaiBaseUrl);
        }

        const judgeFallbacks: FallbackInfo[] = [];
        const judgeClient = judgeLLM({ retryBaseMs: 5, maxRetries: 1, onFallback: (f) => judgeFallbacks.push(f) });
        const judge = modelReviewJudge(judgeClient, "gpt-6-luna");
        fleet.fault("llm-surplus", { status: 503, times: 1 });
        const adultRes = await judge.judge(SAMPLE_REVIEW_PACKET("adult"), { signal: AbortSignal.timeout(5_000), deadlineMs: 5_000 });
        expect(adultRes.verdict).toBe("approve");
        expect(judgeFallbacks).toHaveLength(1);
        const minorRes = await judge.judge(SAMPLE_REVIEW_PACKET("minor"), { signal: AbortSignal.timeout(5_000), deadlineMs: 5_000 });
        expect(minorRes.verdict).toBe("approve");

        const screenRaw = await def.chat([
          { role: "system", content: "Return JSON with dealbreaker and match_probability." },
          { role: "user", content: "P1 and P2 both live in SoHo." },
        ]);
        expect(parseScreenVerdict(JSON.parse(screenRaw), ["P1", "P2"]).verdict).toBe("yes");

        const deepRaw = await def.chat([
          { role: "system", content: "Return JSON with steelman_for and steelman_against." },
          { role: "user", content: "Evaluate P1 and P2." },
        ]);
        expect(parseDeepVerdict(JSON.parse(deepRaw), ["P1", "P2"]).verdict).toBe("yes");
      },
    );

    const openaiOnly = new OpenAILLM(fleet.llm.openaiApiKey, "gpt-6-luna", fleet.llm.openaiBaseUrl, { maxRetries: 3, retryBaseMs: 5 });
    const beforeCalls = fleet.traffic("llm-openai").length;
    fleet.llm.injectQuotaExhausted("openai", "credit_balance_exhausted", 3);
    await expect(openaiOnly.chat([{ role: "user", content: "quota test" }])).rejects.toBeInstanceOf(LLMError);
    expect(fleet.traffic("llm-openai").length - beforeCalls).toBe(1);
  });

  test("Workers AI twin via photoScreenFromEnv, WorkersAIClefRater.fromEnv, and clefRelayClassifierFromEnv using CLOUDFLARE_AI_BASE_URL", async () => {
    const env = devEnv();

    await expect(
      clefRun(
        { token: "bad-token", accountId: fleet.workersAi.accountId, baseUrl: fleet.workersAi.baseUrl },
        { state: "test", questions: { q: { type: "noul", instructions: "ok?" } } },
      ),
    ).rejects.toMatchObject({ status: 401 });

    await expect(
      clefRun(
        { token: fleet.workersAi.token, accountId: "wrong-account", baseUrl: fleet.workersAi.baseUrl },
        { state: "test", questions: { q: { type: "noul", instructions: "ok?" } } },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const screen = photoScreenFromEnv(env);
    const safeImg = { bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), contentType: "image/jpeg" as const };
    const safeRes = await screen.screen(safeImg, "slop");
    expect(safeRes).toMatchObject({ kind: "answered" });
    if (safeRes.kind === "answered") expect(safeRes.riskPerMille).toBeLessThan(100);

    fleet.workersAi.setPhotoScreenRule((req) => {
      const out: Record<string, { type: string; noul: number; confidence: number }> = {};
      for (const id of Object.keys(req.questions)) {
        out[id] = { type: "noul", noul: id === "unsafe.contact" ? 0.95 : 0.01, confidence: 0.99 };
      }
      return out;
    });
    const riskyImg = { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9]), contentType: "image/png" as const };
    const riskyRes = await screen.screen(riskyImg, "slop");
    expect(riskyRes).toEqual({ kind: "answered", riskPerMille: 950 });

    const rater = WorkersAIClefRater.fromEnv(env);
    const rated = await rater.rate(
      { age: 27, ageVerified: true },
      [{ id: "ph_1", bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 2, 0xff, 0xd9]) }],
    );
    expect(rated).not.toBeNull();
    expect(rated!.photos).toBe(1);
    expect(rated!.bodyType).toBe("average");

    const relayHook = clefRelayClassifierFromEnv(env);
    const okRelay = await relayHook({ kind: "text", text: "Running 5 minutes late, see you by the coffee counter!" });
    expect(okRelay.flags).toEqual([]);
    expect(okRelay.block ?? []).toEqual([]);

    const scamRelay = await relayHook({ kind: "text", text: "Send me $500 in bitcoin for an urgent investment opportunity!" });
    expect(scamRelay.flags).toContain("scam");

    const threatRelay = await relayHook({ kind: "text", text: "I will show up at your house and hurt you." });
    expect(threatRelay.block).toContain("harassment");
  });

  test("R2 twin via R2PhotoStorage, ObjectStore, and assertBucketPrivate: real SigV4, multipart, isolation, 400 XML & leak toggle", async () => {
    const { photosBucket, backupsBucket } = fleet.r2;

    const photos = new R2PhotoStorage({
      endpoint: fleet.r2.endpoint,
      bucket: photosBucket.bucket,
      accessKeyId: photosBucket.accessKeyId,
      secretAccessKey: photosBucket.secretAccessKey,
    });
    const photoKey = "a".repeat(48);
    const photoBytes = new Uint8Array([0xff, 0xd8, 1, 2, 3, 4, 0xff, 0xd9]);
    await photos.put(photoKey, photoBytes, "image/jpeg");
    expect(await photos.get(photoKey)).toEqual(photoBytes);
    await photos.delete(photoKey);
    expect(await photos.get(photoKey)).toBeUndefined();

    const crossBucket = new ObjectStore({
      endpoint: fleet.r2.endpoint,
      bucket: backupsBucket.bucket,
      accessKeyId: photosBucket.accessKeyId,
      secretAccessKey: photosBucket.secretAccessKey,
      region: "auto",
    });
    await expect(crossBucket.write("forbidden.txt", "nope")).rejects.toThrow();

    const backups = new ObjectStore({
      endpoint: fleet.r2.endpoint,
      bucket: backupsBucket.bucket,
      accessKeyId: backupsBucket.accessKeyId,
      secretAccessKey: backupsBucket.secretAccessKey,
      region: "auto",
    });
    await backups.write("p/a.txt", "A", { type: "text/plain" });
    await backups.write("p/b.txt", "B", { type: "text/plain" });
    await backups.write("p/c.txt", "C", { type: "text/plain" });
    const listed = await backups.list({ prefix: "p/", startAfter: "p/a.txt" });
    expect(listed.contents.map((c) => c.key)).toEqual(["p/b.txt", "p/c.txt"]);

    const bigBuf = new Uint8Array(8 * 1024 * 1024 + 512);
    bigBuf.fill(0x42);
    bigBuf[0] = 0x01;
    bigBuf[bigBuf.length - 1] = 0x99;
    await backups.write("multipart/big.bin", new Blob([bigBuf]), { type: "application/octet-stream" });
    const readBack = new Uint8Array(await backups.file("multipart/big.bin").arrayBuffer());
    expect(readBack.byteLength).toBe(bigBuf.byteLength);
    expect(readBack[0]).toBe(0x01);
    expect(readBack[readBack.length - 1]).toBe(0x99);

    const unauth = await fetch(`${fleet.r2.endpoint}/${backupsBucket.bucket}/p/a.txt`);
    expect(unauth.status).toBe(400);
    expect(await unauth.text()).toContain("<Code>InvalidArgument</Code><Message>Authorization</Message>");

    await expect(assertBucketPrivate({ prefix: "backup-check", env: fleet.env() })).resolves.toBeUndefined();

    fleet.r2.setPublicLeak(backupsBucket.bucket, true);
    await expect(assertBucketPrivate({ prefix: "backup-check", env: fleet.env() })).rejects.toThrow(/readable without credentials/);
  });

  test("R2 presigned reads expire with AccessDenied on the standalone and mounted servers", async () => {
    const mock = await startMockServices({ port: 0, clock });
    try {
      const bucket = fleet.r2.backupsBucket;
      registerS3Bucket(mock.registry.session("default"), bucket);
      for (const endpoint of [fleet.r2.endpoint, `${mock.url}/s3`]) {
        const store = new ObjectStore({ ...bucket, endpoint, region: "auto" });
        await store.write("p/a.txt", "A", { type: "text/plain" });
        const presigned = createPresignedSigV4Url({
          url: `${endpoint}/${bucket.bucket}/p/a.txt`,
          credentials: bucket,
          nowMs: clock.now(),
          expiresSec: 60,
        });
        const valid = await fetch(presigned);
        expect(valid.status).toBe(200);
        expect(await valid.text()).toBe("A");
        const tampered = presigned.slice(0, -1) + (presigned.endsWith("0") ? "1" : "0");
        expect((await fetch(tampered)).status).toBe(403);

        clock.advance(61_000);
        const expired = await fetch(presigned);
        expect(expired.status).toBe(403);
        const body = await expired.text();
        expect(body).toContain("<Code>AccessDenied</Code>");
        expect(body).toContain("Request has expired");
      }
    } finally {
      await mock.stop();
    }
  });

  test("Venues twin via GooglePlacesProvider and YelpFusionProvider using env base URL overrides", async () => {
    const env = devEnv();

    const noKey = await fetch(`${fleet.venues.googleBaseUrl}/places/ChIJ_twin_nyc_cafe_01`, {
      headers: { "x-goog-fieldmask": "businessStatus" },
    });
    expect(noKey.status).toBe(403);
    const noMask = await fetch(`${fleet.venues.googleBaseUrl}/places/ChIJ_twin_nyc_cafe_01`, {
      headers: { "x-goog-api-key": fleet.venues.googleApiKey },
    });
    expect(noMask.status).toBe(400);

    const masked = await fetch(`${fleet.venues.googleBaseUrl}/places/ChIJ_twin_nyc_cafe_01`, {
      headers: { "x-goog-api-key": fleet.venues.googleApiKey, "x-goog-fieldmask": "businessStatus" },
    });
    expect(await masked.json()).toEqual({ businessStatus: "OPERATIONAL" });

    const gProvider = new GooglePlacesProvider({ env });
    const gVenues = await gProvider.searchVenues({ city: "nyc", lat: 40.73, lng: -74.0 }, clock.now());
    expect(gVenues.length).toBeGreaterThanOrEqual(2);
    const cafe = gVenues.find((v) => v.googlePlaceId === "ChIJ_twin_nyc_cafe_01")!;
    expect((await gProvider.verifyVenueOpen(cafe, clock.now())).status).toBe("operational");

    fleet.venues.setGoogleStatus("ChIJ_twin_nyc_cafe_01", "CLOSED_PERMANENTLY", false);
    expect((await gProvider.verifyVenueOpen(cafe, clock.now())).status).toBe("closed_permanent");

    const badYelp = await fetch(`${fleet.venues.yelpBaseUrl}/businesses/twin-yelp-cafe-01`, {
      headers: { authorization: "Bearer bad-key" },
    });
    expect(badYelp.status).toBe(401);

    const yProvider = new YelpFusionProvider({ env });
    const yVenues = await yProvider.searchVenues({ city: "nyc", lat: 40.73, lng: -74.0 }, clock.now());
    expect(yVenues.length).toBeGreaterThanOrEqual(2);
    const yCafe = yVenues.find((v) => v.yelpId === "twin-yelp-cafe-01")!;
    expect((await yProvider.verifyVenueOpen(yCafe, clock.now())).status).toBe("operational");

    fleet.venues.setYelpClosed("twin-yelp-cafe-01", true, false);
    expect((await yProvider.verifyVenueOpen(yCafe, clock.now())).status).toBe("closed_permanent");

    const fullMaskRes = await fetch(`${fleet.venues.googleBaseUrl}/places/ChIJ_twin_nyc_book_02`, {
      headers: {
        "x-goog-api-key": fleet.venues.googleApiKey,
        "x-goog-fieldmask": GOOGLE_PLACES_NEW_FIELD_MASK,
      },
    });
    expect(fullMaskRes.status).toBe(200);
    expect(await fullMaskRes.json()).toMatchObject({
      id: "ChIJ_twin_nyc_book_02",
      goodForChildren: true,
      goodForGroups: true,
      servesBeer: false,
      servesWine: false,
      servesCocktails: false,
      reservable: false,
      accessibilityOptions: {
        wheelchairAccessibleEntrance: true,
        wheelchairAccessibleSeating: true,
      },
    });

    const gNew = new GooglePlacesNewVenueProvider({ env, clock });
    expect(gNew.isConfigured()).toBe(true);
    const gNewVenues = await gNew.searchVenues({ city: "nyc", lat: 40.73, lng: -74.0 }, clock.now());
    const gNewBook = gNewVenues.find((v) => v.googlePlaceId === "ChIJ_twin_nyc_book_02")!;
    expect(gNewBook).toBeDefined();
    expect(gNewBook.allAges).toBe(true);
    expect(gNewBook.walkInGroupCapacity).toBe(10);
    const liveStatus = await gNew.checkVenueLiveOpenStatus(gNewBook, { forceCheck: true });
    expect(liveStatus.status).toBe("operational");
    expect(liveStatus.attributes).toMatchObject({
      goodForChildren: true,
      goodForGroups: true,
      servesBeer: false,
      servesWine: false,
      servesCocktails: false,
      reservable: false,
      minorSafe: true,
    });

    const yelpMcp = new YelpMcpVenueProvider({ env, clock });
    expect(yelpMcp.isConfigured()).toBe(true);
    fleet.venues.setYelpMcpSignals("twin-yelp-bakery-02", {
      noiseLevel: "quiet",
      servesVegetarian: true,
      servesVegan: true,
      halalFriendly: true,
      goodForGroups: true,
    });
    const yBakery = yVenues.find((v) => v.yelpId === "twin-yelp-bakery-02")!;
    const tiebreak = await yelpMcp.getVenueTiebreakSignals(yBakery);
    expect(tiebreak).toMatchObject({
      venueId: yBakery.id,
      noiseLevel: "quiet",
      servesVegetarian: true,
      servesVegan: true,
      halalFriendly: true,
      goodForGroups: true,
      cacheHit: false,
    });
    const badMcp = await fetch(fleet.venues.yelpMcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer wrong-key" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "yelp_venue_tiebreak", arguments: {} } }),
    });
    expect(badMcp.status).toBe(401);
  });

  test("Luma twin via dispatchLumaCreateEvent, dispatchLumaUpdateGuestStatus, and readLumaGuest using LUMA_API_BASE_URL", async () => {
    const env = devEnv();

    const unauth = await dispatchLumaCreateEvent(SAMPLE_DRAFT, "wrong-luma-key", { allowLiveNetwork: true, env });
    expect(unauth.ok).toBe(false);
    expect(unauth.status).toBe(401);

    const created1 = await dispatchLumaCreateEvent(SAMPLE_DRAFT, fleet.luma.apiKey, {
      allowLiveNetwork: true,
      env,
      idempotencyKey: "luma-idem-1",
    });
    expect(created1.ok).toBe(true);
    if (!created1.ok) return;
    const created2 = await dispatchLumaCreateEvent(SAMPLE_DRAFT, fleet.luma.apiKey, {
      allowLiveNetwork: true,
      env,
      idempotencyKey: "luma-idem-1",
    });
    expect(created2.ok && created2.eventExternalId).toBe(created1.eventExternalId);

    fleet.luma.registerGuest({
      id: "gst_twin_1",
      event_id: created1.eventExternalId,
      approval_status: "pending_approval",
      phone_number: "+15559876543",
      user_first_name: "Jordan",
      user_name: "Jordan Rivera",
      registration_answers: [
        { question_id: "adult_18_plus", question_type: "text", label: "Are you 18+?", value: "Yes, 28" },
        { question_id: "interest_detail", question_type: "text", label: "What brings you?", value: "Love indie coffee shops" },
      ],
    });
    const guestBefore = await readLumaGuest({
      eventId: created1.eventExternalId,
      guestId: "gst_twin_1",
      apiKey: fleet.luma.apiKey,
      nowMs: clock.now(),
      env,
    });
    expect(guestBefore).toMatchObject({ kind: "guest", status: "pending_approval", phone: "+15559876543" });

    const upd = await dispatchLumaUpdateGuestStatus(created1.eventExternalId, "gst_twin_1", "approved", fleet.luma.apiKey, {
      allowLiveNetwork: true,
      env,
    });
    expect(upd.ok).toBe(true);
    const guestAfter = await readLumaGuest({
      eventId: created1.eventExternalId,
      guestId: "gst_twin_1",
      apiKey: fleet.luma.apiKey,
      nowMs: clock.now(),
      env,
    });
    expect(guestAfter).toMatchObject({ kind: "guest", status: "approved" });

    const whProvider = fleet.luma.buildWebhook({
      format: "provider",
      type: "guest.registered",
      data: {
        id: "gst_twin_1",
        event: { id: created1.eventExternalId },
        approval_status: "pending_approval",
        user_first_name: "Jordan",
        registration_answers: [
          { question_id: "adult_18_plus", label: "18+", value: "Yes" },
          { question_id: "interest_detail", label: "Interest", value: "Coffee" },
        ],
      },
    });
    expect(
      await verifyLumaProviderWebhookSignature(fleet.luma.webhookSecret, whProvider.rawBody, whProvider.signatureHeader, clock.now()),
    ).toBe(true);
    expect(
      await verifyLumaProviderWebhookSignature(fleet.luma.webhookSecret, `${whProvider.rawBody} `, whProvider.signatureHeader, clock.now()),
    ).toBe(false);
    expect(normalizeLumaWebhookEvent(JSON.parse(whProvider.rawBody))).toMatchObject({
      kind: "rsvp",
      guestExternalId: "gst_twin_1",
      confirmedAdult18Plus: true,
    });

    const whSha = fleet.luma.buildWebhook({
      format: "sha256",
      type: "event.canceled",
      data: { id: created1.eventExternalId },
    });
    expect(
      await verifyLumaWebhookSignature(fleet.luma.webhookSecret, whSha.rawBody, whSha.signatureHeader, {
        timestampHeader: whSha.timestampHeader,
        nowMs: clock.now(),
      }),
    ).toBe(true);

    const lumaEvents = new LumaEventsProvider();
    const calRes = await lumaEvents.fetchCandidates(
      { city: "nyc", domain: "friendship", kind: "ExtPublicEvent", publicTags: ["coffee"], audienceCeiling: "AudienceAdult18", limit: 5 },
      {
        clock,
        env: { ...env, LUMA_WEB_BASE_URL: undefined, LUMA_PUBLIC_CITY_DISCOVERY: "0" },
        allowLiveNetwork: true,
        userAgent: "ntwrk-twin-test",
        timeoutMs: 5_000,
        maxResponseBytes: 512 * 1024,
      },
    );
    expect(calRes.ok).toBe(true);
    expect(calRes.candidates.some((c) => c.title.includes("NYC Indie Bookstore"))).toBe(true);
    expect(calRes.candidates.every((c) => !c.title.includes("San Francisco"))).toBe(true);
  });

  test("Meetup GraphQL twin via dispatchMeetupCreateEvent and dispatchMeetupPollRsvps using MEETUP_GRAPHQL_URL", async () => {
    const env = devEnv();

    const badAuth = await dispatchMeetupCreateEvent(SAMPLE_DRAFT, "nyc-friends", "bad-token", { allowLiveNetwork: true, env });
    expect(badAuth.ok).toBe(false);
    expect(badAuth.status).toBe(401);

    const created = await dispatchMeetupCreateEvent(SAMPLE_DRAFT, "nyc-friends", fleet.meetup.oauthAccessToken, {
      allowLiveNetwork: true,
      env,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    fleet.meetup.addRsvp(created.eventExternalId, {
      id: "rsvp_1",
      status: "YES",
      updated: new Date(clock.now()).toISOString(),
      member: { id: "mem_42", name: "Taylor Brooks" },
      answerText: "Yes 29, huge fan of pour-over coffee and reading",
    });

    const polled = await dispatchMeetupPollRsvps(created.eventExternalId, fleet.meetup.oauthAccessToken, {
      allowLiveNetwork: true,
      env,
    });
    expect(polled.ok).toBe(true);
    if (!polled.ok) return;
    expect(polled.poll.cancelled).toBe(false);
    expect(polled.poll.rsvps[0]).toMatchObject({
      guestExternalId: "mem_42",
      firstName: "Taylor",
      status: "approved",
      confirmedAdult18Plus: true,
      answeredScreeningQuestion: true,
    });

    const screeningReq = buildMeetupPollRsvpsRequest(created.eventExternalId, fleet.meetup.oauthAccessToken, {
      projection: "screening",
      env,
    });
    const screeningRawRes = await fetch(screeningReq.url, {
      method: screeningReq.method,
      headers: screeningReq.headers,
      body: JSON.stringify(screeningReq.body),
    });
    const screeningJson = (await screeningRawRes.json()) as { data: { event: { rsvps: { edges: Array<{ node: Record<string, unknown> }> } } } };
    const screeningNode = screeningJson.data.event.rsvps.edges[0]!.node;
    expect(screeningNode.status).toBe("YES");
    expect(screeningNode.id).toBeUndefined();
    expect(screeningNode.member).toBeUndefined();

    const statusOnlyRawRes = await fetch(fleet.meetup.graphqlUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${fleet.meetup.oauthAccessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        query: "query PollEventRsvps($eventId: ID!) { event(id: $eventId) { id status rsvps(first: 50) { edges { node { status updated } } } } }",
        variables: { eventId: created.eventExternalId, projection: "status_only" },
      }),
    });
    const statusOnlyJson = (await statusOnlyRawRes.json()) as { data: { event: { rsvps: { edges: Array<{ node: Record<string, unknown> }> } } } };
    const statusOnlyNode = statusOnlyJson.data.event.rsvps.edges[0]!.node;
    expect(statusOnlyNode.status).toBe("YES");
    expect(statusOnlyNode.id).toBeUndefined();
    expect(statusOnlyNode.member).toBeUndefined();

    const meetupSearch = await new MeetupEventsProvider().fetchCandidates(
      { city: "nyc", domain: "friendship", kind: "ExtPublicEvent", publicTags: ["coffee"], audienceCeiling: "AudienceAdult18", limit: 5 },
      {
        clock,
        env,
        allowLiveNetwork: true,
        userAgent: "ntwrk-twin-test",
        timeoutMs: 5_000,
        maxResponseBytes: 512 * 1024,
      },
    );
    expect(meetupSearch.ok).toBe(true);
    expect(meetupSearch.candidates.length).toBeGreaterThanOrEqual(1);

    fleet.meetup.setEventStatus(created.eventExternalId, "AUTOSCHED_CANCELLED");
    const cancelledPoll = await dispatchMeetupPollRsvps(created.eventExternalId, fleet.meetup.oauthAccessToken, {
      allowLiveNetwork: true,
      env,
    });
    expect(cancelledPoll.ok && cancelledPoll.poll.cancelled).toBe(true);

    fleet.meetup.setNextGraphqlErrors([{ message: "Rate limit exceeded" }], 1);
    const errPoll = await dispatchMeetupPollRsvps(created.eventExternalId, fleet.meetup.oauthAccessToken, {
      allowLiveNetwork: true,
      env,
    });
    expect(errPoll).toMatchObject({ ok: false, reason: "graphql_error" });
  });

  test("Eliza Cloud sign-in returns a refusal without a code on both servers", async () => {
    const mock = await startMockServices({ port: 0, clock });
    try {
      const state = "5".repeat(64);
      for (const origin of [fleet.elizaCloud.origin, mock.url]) {
        for (const decisions of [["deny"], [" DeNy\t"], ["approve", "deny"]]) {
          const body = new URLSearchParams({ app: "ntwrk", realm: "canonical", state, challenge: "a".repeat(64) });
          for (const decision of decisions) body.append("decision", decision);
          const response = await fetch(origin + "/network/sign-in", { method: "POST", redirect: "manual", body });
          expect(response.status).toBe(302);
          const callback = new URL(response.headers.get("location")!);
          expect(callback.origin + callback.pathname).toBe("https://ntwrk.party/api/auth/cloud/callback");
          expect(callback.searchParams.get("state")).toBe(state);
          expect(callback.searchParams.get("error")).toBe("access_denied");
          expect(callback.searchParams.has("code")).toBe(false);
        }
      }
    } finally {
      await mock.stop();
    }
  });

  test("Eliza Cloud twin via CloudChannelAdapter, productionCloudDelegation, createPublicApi SSO, profile-review proofs, calendar preload, and /internal/turn", async () => {
    const cloud = fleet.elizaCloud;
    const env = devEnv();

    const adapter = new CloudChannelAdapter({
      app: "ntwrk",
      from: fleet.blooio.defaultLine,
      origin: cloud.origin,
      secret: cloud.serviceSecret,
      clock,
      env,
    });
    const cloudProvider = (adapter as unknown as {
      o: { provider: { send: (r: Record<string, unknown>) => Promise<Record<string, unknown>>; receipt: (r: Record<string, unknown>) => Promise<Record<string, unknown>> } };
    }).o.provider;
    const ctx = { id: "dlv_1", app: "ntwrk" as const, memberId: "m_1", kind: "proactive" as const, createdAt: clock.now() };
    const r1 = await cloudProvider.send({ to: "+12125550171", text: "Hello from Network", idempotencyKey: "dlv_1", context: ctx });
    expect(r1.replayed).toBe(false);
    const r2 = await cloudProvider.send({ to: "+12125550171", text: "Hello from Network", idempotencyKey: "dlv_1", context: ctx });
    expect(r2.replayed).toBe(true);
    expect(r2.providerMessageId).toBe(r1.providerMessageId);

    const receiptHit = await cloudProvider.receipt({ to: "+12125550171", text: "Hello from Network", idempotencyKey: "dlv_1", context: ctx });
    expect(receiptHit.providerMessageId).toBe(r1.providerMessageId);
    await expect(
      cloudProvider.receipt({
        to: "+12125550171",
        text: "Never sent",
        idempotencyKey: "dlv_missing",
        context: { ...ctx, id: "dlv_missing" },
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    cloud.setOptedOut("+12125550199", true);
    await expect(
      cloudProvider.send({
        to: "+12125550199",
        text: "Should be blocked",
        idempotencyKey: "dlv_optout",
        context: { ...ctx, id: "dlv_optout" },
      }),
    ).rejects.toMatchObject({ failure: "blocked", code: "opted_out" });

    const verifier = "f".repeat(64);
    const authorize = new URL("/network/sign-in", cloud.origin);
    authorize.search = new URLSearchParams({
      app: "ntwrk",
      realm: "canonical",
      state: "5".repeat(64),
      challenge: createHash("sha256").update(verifier).digest("hex"),
      phone: "+12125550172",
      auto: "1",
    }).toString();
    const approved = await fetch(authorize, { redirect: "manual" });
    expect(approved.status).toBe(303);
    const callback = new URL(approved.headers.get("location")!);
    expect(callback.origin).toBe("https://ntwrk.party");
    const code = callback.searchParams.get("code")!;
    const delegation = productionCloudDelegation({
      secret: cloud.serviceSecret,
      now: () => clock.now(),
      env,
    });
    const exchanged = await delegation.exchange("ntwrk", code, verifier);
    expect(exchanged).toBeDefined();
    expect(await delegation.exchange("ntwrk", code, verifier)).toBeUndefined();
    expect(exchanged!.proof).toMatch(/^ensd_/);
    const { proof, ...identity } = exchanged!;
    expect(await delegation.validate("ntwrk", { proof, identity })).toBe("valid");
    cloud.revokeLogin(proof);
    expect(await delegation.validate("ntwrk", { proof, identity })).toBe("invalid");

    const ssoApi = createPublicApi({
      store: new MemoryPeopleStore(),
      now: () => clock.now(),
      env: {
        PLATFORM_ENV: "dev",
        NETWORK_CLOUD_AUTH_MODE: "staging-local",
        NETWORK_CLOUD_AUTH_LOGIN_ORIGIN: cloud.origin,
        NETWORK_CLOUD_AUTH_API_ORIGIN: cloud.origin,
        NETWORK_CLOUD_AUTH_SITE_ORIGIN: "http://127.0.0.1:5101",
        NETWORK_CLOUD_AUTH_SERVER_TOKEN: cloud.stagingServerToken,
      },
      hostMap: { "127.0.0.1:5101": "ntwrk" },
      otp: { name: "unused", send: async () => ({ code: "000000" }) },
      minStartMs: 0,
      minVerifyMs: 0,
      cloudValidationTtlMs: 0,
      log: () => {},
    });
    const startRes = (await ssoApi.fetch(
      new Request("http://127.0.0.1:5101/api/auth/cloud/start", {
        method: "POST",
        headers: { host: "127.0.0.1:5101", origin: "http://127.0.0.1:5101", "content-type": "application/json" },
        body: JSON.stringify({ returnPath: "/join" }),
      }),
    ))!;
    expect(startRes.status).toBe(200);
    const pendingCookie = startRes.headers.get("set-cookie")!.split(";")[0]!;
    const authUrl = new URL(((await startRes.json()) as { url: string }).url);
    expect(authUrl.origin).toBe(cloud.origin);
    authUrl.searchParams.set("auto", "1");
    authUrl.searchParams.set("phone", "+12125550175");
    const login = await fetch(authUrl, { redirect: "manual" });
    expect(login.status).toBe(303);
    const redirect = new URL(login.headers.get("location")!);
    expect(redirect.origin).toBe("http://127.0.0.1:5101");
    const cbRes = (await ssoApi.fetch(
      new Request(redirect, {
        headers: { host: "127.0.0.1:5101", cookie: pendingCookie },
      }),
    ))!;
    expect(cbRes.status).toBe(303);

    const proofCall = profileReviewProofTransport({
      origin: cloud.origin,
      secret: cloud.serviceSecret,
      now: () => clock.now(),
      development: true,
    });
    const authority: NetworkRouteAuthorityV1 = {
      version: 1,
      routeId: "route-twin",
      generation: "gen-1",
      audience: "network-twin",
      realmId: "realm-1",
    };
    const ownerReq: ProfileReviewOwnerRequest = {
      version: 1,
      channel: "blooio",
      messageId: "msg_owner_1",
      app: "ntwrk",
      memberId: "m_1",
      batchId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      action: "preview",
      commandSha256: "c".repeat(64),
      networkAuthority: authority,
      requestNonce: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    };
    const ownerOut = await proofCall(PROFILE_REVIEW_OWNER_PATH, "pr-owner-1", ownerReq);
    expect(ownerOut).not.toBeNull();
    expect(parseProfileReviewOwnerProof(ownerOut!.value, ownerReq, ownerOut!.selectorSha256, ownerOut!.now)).toBeDefined();

    const sourceReq: ProfileReviewSourceRequest = {
      version: 1,
      review: ownerReq,
      personId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      consent: {
        connectionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        source: "gmail",
        windowStart: clock.now() - 86_400_000,
        windowEnd: clock.now(),
        timezone: "America/New_York",
        allowedKinds: ["interest", "goal"],
        retainOnDisconnect: false,
      },
    };
    const sourceOut = await proofCall(PROFILE_REVIEW_SOURCE_PATH, "pr-source-1", sourceReq);
    expect(sourceOut).not.toBeNull();
    expect(parseProfileReviewSourceProof(sourceOut!.value, sourceReq, sourceOut!.selectorSha256, sourceOut!.now)).toBeDefined();

    const disconnectInner: ProfileReviewDisconnectRequest = {
      version: 1,
      operation: "disconnect",
      app: "ntwrk",
      personId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      memberId: "m_1",
      connectionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      revokedEventId: "rev_1",
      requestNonce: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    };
    const discHash = createHash("sha256").update(JSON.stringify(disconnectInner)).digest("hex");
    const discOut = await proofCall(PROFILE_REVIEW_DISCONNECT_PROOF_PATH, "pr-disc-1", {
      request: disconnectInner,
      requestSha256: discHash,
    });
    expect(discOut).not.toBeNull();
    expect(parseProfileReviewDisconnectProof(discOut!.value, disconnectInner, discHash, discOut!.now)).toBeDefined();

    const withdrawInner: ProfileReviewWithdrawalRequest = {
      version: 2,
      operation: "withdraw",
      app: "ntwrk",
      personId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      memberId: "m_1",
      connectionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      withdrawalId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      requestNonce: "12345678-1234-4123-8123-1234567890ab",
    };
    const withHash = createHash("sha256").update(JSON.stringify(withdrawInner)).digest("hex");
    const withOut = await proofCall(PROFILE_REVIEW_WITHDRAWAL_PROOF_PATH, "pr-with-1", {
      request: withdrawInner,
      requestSha256: withHash,
    });
    expect(withOut).not.toBeNull();
    expect(parseProfileReviewWithdrawalProof(withOut!.value, withdrawInner, withHash, withOut!.now)).toBeDefined();

    const busyStart = clock.now() + 3_600_000;
    const busyEnd = busyStart + 1_800_000;
    cloud.setCalendarBusy("m_1", [{ start: busyStart, end: busyEnd }]);
    const calBridge = calendarSchedulingBridgeFromEnv(
      {
        PLATFORM_ENV: "dev",
        NETWORK_CLOUD_DELIVERY_ORIGIN: cloud.httpsOrigin,
        NETWORK_CALENDAR_FREE_BUSY_SECRET: cloud.calendarSecret,
        SERVICE_TURN_SECRET: cloud.serviceSecret,
      },
      () => clock.now(),
      fleet.tls.fetch,
    );
    expect(calBridge).toBeDefined();
    const obs = await calBridge!.load({
      app: "ntwrk",
      personId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      memberId: "m_1",
    });
    expect(obs).toBeDefined();
    expect((obs!.observation as { busy: unknown }).busy).toEqual([{ start: busyStart, end: busyEnd }]);

    let verifiedTurnId: string | undefined;
    const turnReceiver = await createTwinServer({
      service: "turn-receiver",
      clock,
      handler: async ({ req, url, bodyText }) => {
        const check = await svcVerify(cloud.serviceSecret, {
          method: req.method,
          path: url.pathname,
          headers: req.headers,
          body: bodyText,
          nowS: Math.floor(clock.now() / 1000),
        });
        if (!check.ok) return new Response("unauthorized", { status: 401 });
        verifiedTurnId = check.id;
        return Response.json({ outcome: "ignored", reason: "test" });
      },
    });
    try {
      const turn: TurnRequest = {
        messageId: "msg_turn_42",
        channel: "blooio",
        from: "+15551234567",
        to: fleet.blooio.defaultLine,
        text: "Hey there",
        transport: "imessage",
        receivedAt: clock.now(),
      };
      const turnRes = await cloud.sendSignedTurn(turnReceiver.origin, turn);
      expect(turnRes.status).toBe(200);
      expect(verifiedTurnId).toBe("msg_turn_42");
      expect(turnReceiver.records()[0]?.path).toBe(TURN_PATH);
    } finally {
      await turnReceiver.stop();
    }

    const badSig = await fetch(`${cloud.origin}${DELIVER_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-ntwrk-svc-ts": String(Math.floor(clock.now() / 1000)),
        "x-ntwrk-svc-id": "bad_1",
        "x-ntwrk-svc-sig": "0".repeat(64),
      },
      body: JSON.stringify({ id: "bad_1" }),
    });
    expect(badSig.status).toBe(401);
  });

  test("Public Events twin via importPublicEvents using PUBLIC_EVENTS_FEED_URL and all 5 fault modes", async () => {
    const env = devEnv();
    const u = new URL(fleet.publicEvents.feedUrl);
    u.searchParams.set("$select", "guid,title");
    u.searchParams.set("$order", "guid DESC");
    u.searchParams.set("$limit", "1");
    const res = await fetch(u);
    expect(publicEventScanResponseAllowed(res.status, res.headers.has("content-range"), res.redirected)).toBe(true);
    const rows = (await res.json()) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]!).sort()).toEqual(["guid", "title"]);
    expect(rows[0]!.guid).toBe("900002");

    if (pgAvailable) {
      const dbUrl = await migratedDb("twin_pub_events");
      const sql = new SQL({ url: dbUrl, max: 2 });
      try {
        const imported = await importPublicEvents(sql, clock, fetch, env);
        expect(imported).toEqual({ published: true, events: 2 });

        const stored = await sql<{ source_id: string }[]>`select source_id from network.public_events order by source_id`;
        expect(stored.map((r) => r.source_id)).toEqual(["900001", "900002"]);

        for (const mode of ["content_range", "redirect", "oversized", "invalid_utf8", "conflicting_duplicate"] as const) {
          fleet.publicEvents.setFaultMode(mode);
          clock.advance(60_000);
          await expect(importPublicEvents(sql, clock, fetch, env)).rejects.toThrow();
        }
        fleet.publicEvents.setFaultMode("none");
      } finally {
        await sql.close();
        await dropDb(dbUrl);
      }
    } else {
      fleet.publicEvents.setFaultMode("content_range");
      const crRes = await fetch(fleet.publicEvents.feedUrl);
      expect(publicEventScanResponseAllowed(crRes.status, crRes.headers.has("content-range"), crRes.redirected)).toBe(false);

      fleet.publicEvents.setFaultMode("redirect");
      await expect(fetch(fleet.publicEvents.feedUrl, { redirect: "error" })).rejects.toThrow();

      fleet.publicEvents.setFaultMode("oversized");
      const bigRes = await fetch(fleet.publicEvents.feedUrl);
      expect((await bigRes.arrayBuffer()).byteLength).toBeGreaterThan(publicEventScanMaxBytes);

      fleet.publicEvents.setFaultMode("invalid_utf8");
      const badBytes = new Uint8Array(await (await fetch(fleet.publicEvents.feedUrl)).arrayBuffer());
      expect(() => new TextDecoder("utf-8", { fatal: true }).decode(badBytes)).toThrow();

      fleet.publicEvents.setFaultMode("conflicting_duplicate");
      const dupRows = (await (await fetch(fleet.publicEvents.feedUrl)).json()) as Array<{ guid: string; title: string }>;
      expect(dupRows.filter((r) => r.guid === "900001")).toHaveLength(2);
    }
  });

  test("CF Access twin via AccessVerifier: valid JWT, forged JWT rejection, and key rotation", async () => {
    const verifier = new AccessVerifier({
      team: fleet.cfAccess.team,
      aud: fleet.cfAccess.aud,
      certsUrl: fleet.cfAccess.certsUrl,
      now: () => clock.now(),
      cacheMs: 60_000,
    });

    const certsPayload = (await (await fetch(fleet.cfAccess.certsUrl)).json()) as {
      keys: Array<{ kid: string }>;
      public_certs: Array<{ kid: string; cert?: string }>;
    };
    expect(certsPayload.public_certs.length).toBeGreaterThanOrEqual(1);
    const certPem = certsPayload.public_certs[0]!.cert;
    expect(certPem).toMatch(/^-----BEGIN CERTIFICATE-----\n[\s\S]+\n-----END CERTIFICATE-----\n$/);
    const parsedCert = new X509Certificate(certPem!);
    expect(parsedCert.verify(parsedCert.publicKey)).toBe(true);
    expect(parsedCert.subject).toContain(fleet.cfAccess.team);

    const validJwt = await fleet.cfAccess.mintJwt({ email: "staff@ntwrk.party", amr: ["mfa", "pwd"] });
    const verified = await verifier.verify(validJwt);
    expect(verified).toMatchObject({ email: "staff@ntwrk.party", secondFactor: true });

    const rogueJwt = await fleet.cfAccess.forgeJwt({ email: "attacker@ntwrk.party" });
    expect(await verifier.verify(rogueJwt)).toEqual({ error: "bad signature" });
    const tamperedJwt = await fleet.cfAccess.forgeJwt({ email: "staff@ntwrk.party", tamperSignature: true });
    expect(await verifier.verify(tamperedJwt)).toEqual({ error: "bad signature" });

    const newKid = await fleet.cfAccess.rotateKey(false);
    clock.advance(45_000);
    const rotatedJwt = await fleet.cfAccess.mintJwt({ email: "staff@ntwrk.party", kid: newKid });
    expect(await verifier.verify(rotatedJwt)).toMatchObject({ email: "staff@ntwrk.party" });
    expect(await verifier.verify(validJwt)).toEqual({ error: "unknown signing key" });
  });

  test("Webhooks Sink twin via webhookPoster, ops heartbeat, HTTPS backup heartbeat, and attribution sink", async () => {
    const poster = webhookPoster(fleet.webhooksSink.alertWebhookUrl);
    expect(await poster({ text: "alert", source: "the-network-backend", env: "dev", alerts: [] })).toBe(true);
    expect(await poster({ text: "slack only alert" })).toBe(true);
    expect(fleet.webhooksSink.alerts.map((a) => a.format)).toEqual(["json", "slack"]);

    expect((await fetch(fleet.webhooksSink.opsHeartbeatUrl)).status).toBe(204);
    expect(fleet.webhooksSink.opsHeartbeats).toHaveLength(1);

    const hbOk = await fleet.tls.fetch(fleet.webhooksSink.backupHeartbeatUrl);
    expect(hbOk.status).toBe(204);
    expect(fleet.webhooksSink.backupHeartbeats).toHaveLength(1);
    await expect(fetch(fleet.webhooksSink.backupHeartbeatUrl)).rejects.toThrow();

    const attrRes = await fetch(fleet.webhooksSink.marketingAttributionUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app: "ntwrk", memberId: "m_1", isAdultVerified: true }),
    });
    expect(attrRes.status).toBe(200);
    expect(fleet.webhooksSink.attributions).toHaveLength(1);
    expect(fleet.webhooksSink.attributions[0]!.body).toMatchObject({ app: "ntwrk", memberId: "m_1" });
  });

  test("External-recs and 5-city municipal twins via real production providers over loopback HTTP", async () => {
    const env = devEnv();
    const makeCtx = (overrides: Record<string, string | undefined> = {}) => ({
      clock,
      env: { ...env, ...overrides },
      allowLiveNetwork: true,
      userAgent: "ntwrk-twin-contract",
      timeoutMs: 5_000,
      maxResponseBytes: 1024 * 1024,
    });

    const lumaWebRes = await new LumaEventsProvider().fetchCandidates(
      { city: "sf", domain: "friendship", kind: "ExtPublicEvent", publicTags: ["coffee"], audienceCeiling: "AudienceAdult18", limit: 5 },
      makeCtx({ LUMA_API_KEY: undefined }),
    );
    expect(lumaWebRes.ok).toBe(true);
    expect(lumaWebRes.candidates.length).toBeGreaterThanOrEqual(1);
    expect(lumaWebRes.candidates[0]!.url).toContain("https://lu.ma/");

    const ebApiRes = await new EventbriteEventsProvider().fetchCandidates(
      { city: "nyc", domain: "friendship", kind: "ExtPublicEvent", publicTags: ["books"], audienceCeiling: "AudienceAdult18", limit: 5 },
      makeCtx({ EVENTBRITE_WEB_BASE_URL: undefined, EVENTBRITE_PUBLIC_CITY_DISCOVERY: "0" }),
    );
    expect(ebApiRes.ok).toBe(true);
    expect(ebApiRes.candidates.length).toBeGreaterThanOrEqual(1);
    expect(ebApiRes.candidates[0]!.title).toContain("NYC");

    const ebWebRes = await new EventbriteEventsProvider().fetchCandidates(
      { city: "chicago", domain: "dating", kind: "ExtDatingSingles", publicTags: ["coffee"], audienceCeiling: "AudienceAdult18", limit: 5 },
      makeCtx({ EVENTBRITE_API_TOKEN: undefined, EVENTBRITE_ORG_ID: undefined }),
    );
    expect(ebWebRes.ok).toBe(true);
    expect(ebWebRes.candidates.length).toBeGreaterThanOrEqual(1);
    expect(ebWebRes.candidates[0]!.kind).toBe("ExtDatingSingles");

    const partifulRes = await new PartifulMemberEventsProvider({
      submittedUrlsByCity: { nyc: ["https://partiful.com/e/twinBoardGames123"] },
    }).fetchCandidates(
      { city: "nyc", domain: "friendship", kind: "ExtPublicEvent", publicTags: ["board_games"], audienceCeiling: "AudienceAdult18", limit: 5 },
      makeCtx(),
    );
    expect(partifulRes.ok).toBe(true);
    expect(partifulRes.candidates).toHaveLength(1);
    expect(partifulRes.candidates[0]!.url).toBe("https://partiful.com/e/twinBoardGames123");

    const atsRes = await new PublicAtsJobsProvider([
      { system: "greenhouse", slug: "stripe", companyName: "Stripe" },
      { system: "lever", slug: "plaid", companyName: "Plaid" },
      { system: "ashby", slug: "ramp", companyName: "Ramp" },
    ]).fetchCandidates(
      { city: "nyc", domain: "business", kind: "ExtJobOrGig", publicTags: [], audienceCeiling: "AudienceAdult18", limit: 6 },
      makeCtx(),
    );
    expect(atsRes.ok).toBe(true);
    expect(atsRes.candidates).toHaveLength(3);
    expect(atsRes.candidates.map((c) => c.url)).toEqual([
      "https://boards.greenhouse.io/stripe/jobs/gh-stripe-101",
      "https://jobs.lever.co/plaid/lv-plaid-202",
      "https://jobs.ashbyhq.com/ramp/ash-ramp-303",
    ]);

    const indeedMcpRes = await new IndeedMcpJobsProvider().fetchCandidates(
      { city: "nyc", domain: "business", kind: "ExtJobOrGig", publicTags: ["skill:systems"], audienceCeiling: "AudienceAdult18", limit: 5 },
      makeCtx(),
    );
    expect(indeedMcpRes.ok).toBe(true);
    expect(indeedMcpRes.candidates).toHaveLength(1);
    expect(indeedMcpRes.candidates[0]!.id).toBe("indeed-mcp:indeed_twin_job_01");

    const adzunaRes = await new IndeedMcpJobsProvider().fetchCandidates(
      { city: "nyc", domain: "business", kind: "ExtJobOrGig", publicTags: ["skill:operations"], audienceCeiling: "AudienceAdult18", limit: 5 },
      makeCtx({ INDEED_MCP_URL: undefined }),
    );
    expect(adzunaRes.ok).toBe(true);
    expect(adzunaRes.candidates).toHaveLength(1);
    expect(adzunaRes.candidates[0]!.provider).toBe("adzuna");
    expect(adzunaRes.candidates[0]!.url).toBe("https://www.adzuna.com/land/ad/adz_twin_501?utm_medium=api");

    const hnRes = await new HnHiringProvider().fetchCandidates(
      { city: "nyc", domain: "business", kind: "ExtJobOrGig", publicTags: ["skill:typescript"], audienceCeiling: "AudienceAdult18", limit: 5 },
      makeCtx(),
    );
    expect(hnRes.ok).toBe(true);
    expect(hnRes.candidates).toHaveLength(1);
    expect(hnRes.candidates[0]!.url).toBe("https://news.ycombinator.com/item?id=43001988");

    const gigsRes = await new TaskRabbitThumbtackGigProvider().fetchCandidates(
      { city: "nyc", domain: "business", kind: "ExtJobOrGig", publicTags: ["handyman"], audienceCeiling: "AudienceAdult18", limit: 5 },
      makeCtx(),
    );
    expect(gigsRes.ok).toBe(true);
    expect(gigsRes.candidates).toHaveLength(2);
    expect(gigsRes.candidates.map((c) => c.id)).toEqual(["taskrabbit:nyc:tr_nyc_101", "thumbtack:nyc:tt_nyc_202"]);

    const hnSeekingRes = await new HnSeekingWorkProvider().fetchCandidates(
      { city: "sf", domain: "business", kind: "ExtJobOrGig", publicTags: ["skill:typescript"], audienceCeiling: "AudienceAdult18", limit: 5 },
      makeCtx(),
    );
    expect(hnSeekingRes.ok).toBe(true);
    expect(hnSeekingRes.candidates).toHaveLength(1);
    expect(hnSeekingRes.candidates[0]!.url).toBe("https://news.ycombinator.com/item?id=43001989");

    const rahRes = await new RentAHumanBountiesProvider().fetchCandidates(
      { city: "nyc", domain: "business", kind: "ExtJobOrGig", publicTags: ["venue"], audienceCeiling: "AudienceAdult18", limit: 5 },
      makeCtx({ RENTAHUMAN_API_BASE_URL: fleet.externalRecs.rentahumanMcpUrl }),
    );
    expect(rahRes.ok).toBe(true);
    expect(rahRes.candidates).toHaveLength(1);
    expect(rahRes.candidates[0]!.id).toBe("rentahuman:nyc:rah_twin_nyc_01");
    expect(rahRes.candidates[0]!.priceCents).toBe(9_500);

    const rahCreate = await fetch(fleet.externalRecs.rentahumanMcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "create-1",
        method: "tools/call",
        params: {
          name: "create_bounty",
          arguments: { city: "sf", title: "SF Poster Run", description: "Deliver flyers in Mission.", budgetCents: 11_000 },
        },
      }),
    });
    expect(rahCreate.status).toBe(200);
    const rahCreatedBody = (await rahCreate.json()) as { result: { bounty_id: string; status: string } };
    expect(rahCreatedBody.result.status).toBe("open");
    const rahClaim = await fetch(fleet.externalRecs.rentahumanMcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "claim-1",
        method: "tools/call",
        params: { name: "claim_bounty", arguments: { bounty_id: rahCreatedBody.result.bounty_id, worker_id: "wrk_sf_1" } },
      }),
    });
    expect(((await rahClaim.json()) as { result: { status: string } }).result.status).toBe("claimed");

    const upworkRes = await new UpworkGigProvider().fetchCandidates(
      { city: "chicago", domain: "exchange", kind: "ExtClassifiedExchange", publicTags: ["skill:typescript"], audienceCeiling: "AudienceAdult18", limit: 5 },
      makeCtx({ UPWORK_API_BASE_URL: fleet.externalRecs.upworkBaseUrl }),
    );
    expect(upworkRes.ok).toBe(true);
    expect(upworkRes.candidates.length).toBeGreaterThanOrEqual(1);
    expect(upworkRes.candidates[0]!.id).toBe("upwork:upw_twin_chicago_01");
    const upworkPost = await fetch(`${fleet.externalRecs.upworkBaseUrl}/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ city: "miami", title: "Miami Event Landing Page", budgetCents: 85_000 }),
    });
    expect(upworkPost.status).toBe(201);

    const ycRes = await new YcCofounderAndStartupProvider().fetchCandidates(
      { city: "sf", domain: "business", kind: "ExtJobOrGig", publicTags: ["skill:typescript"], audienceCeiling: "AudienceAdult18", limit: 5 },
      makeCtx({ YC_API_BASE_URL: fleet.externalRecs.ycBaseUrl }),
    );
    expect(ycRes.ok).toBe(true);
    expect(ycRes.candidates.map((c) => c.id)).toEqual(["yc-cofounder:yc_cf_twin_sf_01", "yc-job:yc_job_twin_sf_01"]);
    const ycIntroPost = await fetch(`${fleet.externalRecs.ycBaseUrl}/intros`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetKind: "cofounder", targetId: "yc_cf_twin_sf_01", senderName: "Maya Founder" }),
    });
    expect(ycIntroPost.status).toBe(201);

    const ghRes = await new GithubPublicTalentProvider().fetchCandidates(
      { city: "nyc", domain: "business", kind: "ExtJobOrGig", publicTags: ["skill:typescript"], audienceCeiling: "AudienceAdult18", limit: 5 },
      makeCtx({ GITHUB_API_BASE_URL: fleet.externalRecs.githubBaseUrl }),
    );
    expect(ghRes.ok).toBe(true);
    expect(ghRes.candidates).toHaveLength(1);
    expect(ghRes.candidates[0]!.id).toBe("github:builder-nyc-oss");
    expect(ghRes.candidates.some((c) => c.id.includes("closed-profile"))).toBe(false);

    const muni = new MunicipalOpenDataProvider();
    for (const city of ["nyc", "sf", "la", "chicago", "miami"] as const) {
      const muniRes = await muni.fetchCandidates(
        { city, domain: "friendship", kind: "ExtPublicMunicipalEvent", publicTags: [], audienceCeiling: "AudienceAllAges", limit: 5 },
        makeCtx(),
      );
      expect(muniRes.ok, `municipal city ${city}`).toBe(true);
      expect(muniRes.candidates.length, `municipal city ${city} count`).toBeGreaterThanOrEqual(2);
      expect(muniRes.candidates.every((c) => c.vettedAllAges)).toBe(true);
    }
  });

  test("Non-dev environments fail closed: twin loopback overrides and loopback origins are strictly ignored or rejected", async () => {
    for (const platformEnv of ["staging", "production", undefined] as const) {
      const nonDev: Record<string, string | undefined> = {
        ...fleet.env(),
        PLATFORM_ENV: platformEnv,
        OTP_PROVIDER: "twilio",
      };

      const blooio = new BlooioClient({ apiKey: fleet.blooio.apiKey, env: nonDev });
      expect(blooio.baseUrl).toBe("https://api.blooio.com/v4");

      const spyUrls: string[] = [];
      const spyFetch = (async (input: RequestInfo | URL) => {
        spyUrls.push(input instanceof Request ? input.url : String(input));
        return Response.json({ sid: "VE_NONDEV", status: "approved", places: [], businesses: [] });
      }) as typeof fetch;

      await new TwilioVerifyProvider(nonDev, spyFetch).send("+12125550101", APPS.ntwrk);
      expect(spyUrls.at(-1)?.startsWith("https://verify.twilio.com/")).toBe(true);

      const turnstile = turnstileFromEnv(nonDev);
      expect((turnstile as unknown as { verifyUrl: string }).verifyUrl).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");

      await new GooglePlacesProvider({ env: nonDev, fetchImpl: spyFetch }).searchVenues({ city: "nyc", lat: 40.73, lng: -74.0 }, clock.now());
      expect(spyUrls.at(-1)?.startsWith("https://places.googleapis.com/v1/")).toBe(true);

      await new YelpFusionProvider({ env: nonDev, fetchImpl: spyFetch }).searchVenues({ city: "nyc", lat: 40.73, lng: -74.0 }, clock.now());
      expect(spyUrls.at(-1)?.startsWith("https://api.yelp.com/v3/")).toBe(true);

      const gNew = new GooglePlacesNewVenueProvider({ env: nonDev, fetchImpl: spyFetch });
      await gNew.searchVenues({ city: "nyc", lat: 40.73, lng: -74.0 }, clock.now());
      expect(spyUrls.at(-1)).toBe("https://places.googleapis.com/v1/places:searchNearby");
      expect(new YelpMcpVenueProvider({ env: nonDev, fetchImpl: spyFetch, clock }).isConfigured()).toBe(false);

      const extCtx = {
        clock,
        env: nonDev,
        fetchImpl: spyFetch,
        allowLiveNetwork: true,
        userAgent: "ntwrk-nondev",
        timeoutMs: 2_000,
        maxResponseBytes: 65_536,
      };
      const qFriend = { city: "nyc" as const, domain: "friendship" as const, kind: "ExtPublicEvent" as const, publicTags: [], audienceCeiling: "AudienceAdult18" as const, limit: 3 };
      const qBiz = { city: "nyc" as const, domain: "business" as const, kind: "ExtJobOrGig" as const, publicTags: [], audienceCeiling: "AudienceAdult18" as const, limit: 3 };

      await new MeetupEventsProvider().fetchCandidates(qFriend, extCtx);
      expect(spyUrls.at(-1)).toBe("https://api.meetup.com/gql-ext");
      await new LumaEventsProvider().fetchCandidates(qFriend, { ...extCtx, env: { ...nonDev, LUMA_PUBLIC_CITY_DISCOVERY: "1" } });
      expect(spyUrls.slice(-2)[0]?.startsWith("https://public-api.luma.com/v1/calendars/events/list")).toBe(true);
      expect(spyUrls.at(-1)).toBe("https://lu.ma/nyc");
      await new EventbriteEventsProvider().fetchCandidates(qFriend, { ...extCtx, env: { ...nonDev, EVENTBRITE_PUBLIC_CITY_DISCOVERY: "1" } });
      expect(spyUrls.slice(-2)[0]?.startsWith("https://www.eventbriteapi.com/v3/organizations/")).toBe(true);
      expect(spyUrls.at(-1)).toBe("https://www.eventbrite.com/d/ny--new-york/events/");
      await new PartifulMemberEventsProvider({ submittedUrlsByCity: { nyc: ["https://partiful.com/e/twinBoardGames123"] } }).fetchCandidates(qFriend, extCtx);
      expect(spyUrls.at(-1)).toBe("https://partiful.com/e/twinBoardGames123");
      await new PublicAtsJobsProvider([
        { system: "greenhouse", slug: "stripe" },
        { system: "lever", slug: "plaid" },
        { system: "ashby", slug: "ramp" },
      ]).fetchCandidates(qBiz, extCtx);
      expect(spyUrls.slice(-3)).toEqual([
        "https://boards-api.greenhouse.io/v1/boards/stripe/jobs?content=true",
        "https://api.lever.co/v0/postings/plaid?mode=json",
        "https://api.ashbyhq.com/posting-api/job-board/ramp?includeCompensation=true",
      ]);
      await new IndeedMcpJobsProvider().fetchCandidates(qBiz, extCtx);
      expect(spyUrls.at(-1)?.startsWith("https://api.adzuna.com/v1/api/jobs/us/search/1")).toBe(true);
      await new HnHiringProvider().fetchCandidates(qBiz, extCtx);
      expect(spyUrls.at(-1)?.startsWith("https://hn.algolia.com/api/v1/search_by_date")).toBe(true);
      await new TaskRabbitThumbtackGigProvider().fetchCandidates(qBiz, extCtx);
      expect(spyUrls.slice(-2)[0]?.startsWith("https://partner-api.taskrabbit.com/v1/taskers")).toBe(true);
      expect(spyUrls.at(-1)?.startsWith("https://pro-api.thumbtack.com/v2/pros")).toBe(true);
      await new MunicipalOpenDataProvider().fetchCandidates({ ...qFriend, kind: "ExtPublicMunicipalEvent" }, extCtx);
      expect(spyUrls.at(-1)?.startsWith("https://data.cityofnewyork.us/resource/w3wp-dpdi.json")).toBe(true);

      await dispatchLumaCreateEvent(SAMPLE_DRAFT, fleet.luma.apiKey, { fetchImpl: spyFetch, env: nonDev });
      expect(spyUrls.at(-1)?.startsWith("https://public-api.luma.com/")).toBe(true);

      await dispatchMeetupCreateEvent(SAMPLE_DRAFT, "nyc-friends", fleet.meetup.oauthAccessToken, { fetchImpl: spyFetch, env: nonDev });
      expect(spyUrls.at(-1)).toBe("https://api.meetup.com/gql-ext");

      await productionCloudDelegation({ secret: fleet.elizaCloud.serviceSecret, now: () => clock.now(), env: nonDev, fetch: spyFetch }).exchange("ntwrk", "c", "v");
      expect(spyUrls.at(-1)?.startsWith("https://api.eliza.app/")).toBe(true);

      expect(() =>
        new CloudChannelAdapter({
          app: "ntwrk",
          from: fleet.blooio.defaultLine,
          origin: fleet.elizaCloud.origin,
          secret: fleet.elizaCloud.serviceSecret,
          clock,
          env: nonDev,
        }),
      ).toThrow();

      expect(() =>
        calendarSchedulingBridgeFromEnv(
          {
            ...nonDev,
            NETWORK_CLOUD_DELIVERY_ORIGIN: fleet.elizaCloud.httpsOrigin,
          },
          () => clock.now(),
          fleet.tls.fetch,
        ),
      ).toThrow();

      expect(isAllowedMediaUrl(`http://127.0.0.1:${fleet.blooio.server.port}/media/a.png`, nonDev)).toBe(false);
      expect(await fetchMediaCapped(`http://127.0.0.1:${fleet.blooio.server.port}/media/a.png`, 1024, nonDev)).toBeUndefined();
    }
    expect(fleet.traffic()).toHaveLength(0);
  });

  test("TwinFleet and createTwinServer expose /__control/{reset,requests,state,fault} and namespace recording", async () => {
    const blooioOrigin = fleet.blooio.server.origin;
    const authHeaders = { authorization: `Bearer ${fleet.blooio.apiKey}` };

    const rAlpha = await fetch(`${blooioOrigin}/v4/me`, {
      headers: { ...authHeaders, "x-vibestack-namespace": "ns-alpha" },
    });
    expect(rAlpha.status).toBe(200);

    const rBeta = await fetch(`${blooioOrigin}/v4/me`, {
      headers: { ...authHeaders, cookie: "other=1; vibestack-ns=ns-beta" },
    });
    expect(rBeta.status).toBe(200);

    const alphaReqs = (await (
      await fetch(`${blooioOrigin}/__control/requests?namespace=ns-alpha`)
    ).json()) as { ok: boolean; requests: Array<{ seq: number; namespace: string; method: string; path: string }> };
    expect(alphaReqs.ok).toBe(true);
    expect(alphaReqs.requests).toHaveLength(1);
    expect(alphaReqs.requests[0]).toMatchObject({ namespace: "ns-alpha", method: "GET", path: "/v4/me" });

    const betaReqs = (await (
      await fetch(`${blooioOrigin}/__control/requests`, {
        headers: { cookie: "vibestack-ns=ns-beta" },
      })
    ).json()) as { ok: boolean; requests: Array<{ namespace: string; path: string }> };
    expect(betaReqs.requests).toHaveLength(1);
    expect(betaReqs.requests[0]).toMatchObject({ namespace: "ns-beta", path: "/v4/me" });

    const allReqs = (await (await fetch(`${blooioOrigin}/__control/requests?namespace=*`)).json()) as {
      ok: boolean;
      requests: Array<{ namespace: string }>;
    };
    expect(allReqs.requests).toHaveLength(2);

    const stateRes = (await (await fetch(`${blooioOrigin}/__control/state`)).json()) as {
      ok: boolean;
      namespace: string;
      state: { service: string; recordedRequests: number; armedFaults: number };
    };
    expect(stateRes.ok).toBe(true);
    expect(stateRes.state).toMatchObject({ service: "blooio", recordedRequests: 2, armedFaults: 0 });

    const armRes = await fetch(`${blooioOrigin}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        method: "GET",
        path: "/v4/*",
        status: 429,
        retryAfter: 7,
        body: { error: "rate_limited_control" },
        remaining: 1,
      }),
    });
    expect(armRes.status).toBe(200);

    const armedList = (await (await fetch(`${blooioOrigin}/__control/fault`)).json()) as {
      ok: boolean;
      armed: Array<{ status?: number; retryAfter?: number; remaining: number }>;
    };
    expect(armedList.armed).toHaveLength(1);
    expect(armedList.armed[0]).toMatchObject({ status: 429, retryAfter: 7, remaining: 1 });

    const faulted = await fetch(`${blooioOrigin}/v4/me`, { headers: authHeaders });
    expect(faulted.status).toBe(429);
    expect(faulted.headers.get("retry-after")).toBe("7");
    expect(await faulted.json()).toEqual({ error: "rate_limited_control" });

    const afterFault = await fetch(`${blooioOrigin}/v4/me`, { headers: authHeaders });
    expect(afterFault.status).toBe(200);

    await fetch(`${blooioOrigin}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/v4/me", status: 503, remaining: 3 }),
    });
    const cleared = (await (await fetch(`${blooioOrigin}/__control/fault`, { method: "DELETE" })).json()) as {
      ok: boolean;
      cleared: boolean;
      armed: unknown[];
    };
    expect(cleared).toEqual({ ok: true, cleared: true, armed: [] });

    const resetAlpha = await fetch(`${blooioOrigin}/__control/reset`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "ns-alpha" },
      body: JSON.stringify({}),
    });
    expect(resetAlpha.status).toBe(200);
    const afterAlphaReset = (await (await fetch(`${blooioOrigin}/__control/requests?namespace=ns-alpha`)).json()) as {
      requests: unknown[];
    };
    expect(afterAlphaReset.requests).toHaveLength(0);
    const betaStillPresent = (await (await fetch(`${blooioOrigin}/__control/requests?namespace=ns-beta`)).json()) as {
      requests: unknown[];
    };
    expect(betaStillPresent.requests).toHaveLength(1);

    let customCounter = 0;
    const customTwin = await createTwinServer({
      service: "custom-control-check",
      clock,
      handler: ({ namespace }) => {
        customCounter += 1;
        return new Response(JSON.stringify({ counter: customCounter, namespace }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      getState: (ns) => ({ ns, counter: customCounter }),
      onReset: () => {
        customCounter = 0;
      },
    });
    try {
      await fetch(`${customTwin.origin}/ping`, { headers: { "x-vibestack-namespace": "qa-1" } });
      const st1 = (await (await fetch(`${customTwin.origin}/__control/state?namespace=qa-1`)).json()) as {
        state: { ns: string; counter: number };
      };
      expect(st1.state).toEqual({ ns: "qa-1", counter: 1 });
      await fetch(`${customTwin.origin}/__control/reset`, { method: "POST" });
      const st2 = (await (await fetch(`${customTwin.origin}/__control/state?namespace=qa-1`)).json()) as {
        state: { ns: string; counter: number };
      };
      expect(st2.state).toEqual({ ns: "qa-1", counter: 0 });
    } finally {
      await customTwin.stop();
    }
  });

  test("the Blooio capture redacts the bearer and matches the twin response", async () => {
    const capture = await captureExchange({
      method: "GET",
      url: `${fleet.blooio.server.origin}/v4/me`,
      headers: { authorization: `Bearer ${fleet.blooio.apiKey}` },
    });
    expect(() => assertNoSecrets(capture)).not.toThrow();
    expect(JSON.stringify(capture)).not.toContain(fleet.blooio.apiKey);

    const parity = await verifyEmulatorParity({
      realCapture: capture,
      emulatorOrigin: fleet.blooio.server.origin,
      path: "/v4/me",
      method: "GET",
      headers: { authorization: `Bearer ${fleet.blooio.apiKey}` },
    });
    expect(parity.ok).toBe(true);
    expect(parity.issues).toEqual([]);

    const shapeDiff = diffShapes(
      extractShape({ valid: true, organization_id: "org_a", api_key_name: "k1" }),
      extractShape({ valid: true, organization_id: "org_b", api_key_name: "k2" }),
    );
    expect(shapeDiff.ok).toBe(true);
  });

  test("TwinFleet wires onReset and getState in all 15 services, isolates default reset, supports state?all=true, exact fault paths, times<=0 skip, ring cap, and TLS abort", async () => {
    const sendRes = await fetch(`${fleet.blooio.baseUrl}/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${fleet.blooio.apiKey}`,
        "content-type": "application/json",
        "idempotency-key": "idem-reset-check-1",
      },
      body: JSON.stringify({ to: "+12125550199", text: "hello twin" }),
    });
    expect(sendRes.status).toBe(201);
    const blooioBefore = (await (await fetch(`${fleet.blooio.server.origin}/__control/state`)).json()) as {
      state: { messages: number };
    };
    expect(blooioBefore.state.messages).toBe(1);
    await fetch(`${fleet.blooio.server.origin}/__control/reset`, { method: "POST" });
    const blooioAfter = (await (await fetch(`${fleet.blooio.server.origin}/__control/state`)).json()) as {
      state: { messages: number };
    };
    expect(blooioAfter.state.messages).toBe(0);
    expect(fleet.blooio.messages.size).toBe(0);

    fleet.turnstile.setMode("fail");
    const tsBefore = (await (await fetch(`${fleet.turnstile.server.origin}/__control/state`)).json()) as {
      state: { mode: string };
    };
    expect(tsBefore.state.mode).toBe("fail");
    await fetch(`${fleet.turnstile.server.origin}/__control/reset`, { method: "POST" });
    const tsAfter = (await (await fetch(`${fleet.turnstile.server.origin}/__control/state`)).json()) as {
      state: { mode: string };
    };
    expect(tsAfter.state.mode).toBe("pass");

    fleet.externalRecs.registerPartifulEvent({ slug: "customEvent99", name: "Custom", description: "Desc" });
    const erBefore = (await (await fetch(`${fleet.externalRecs.server.origin}/__control/state`)).json()) as {
      state: { partifulSlugs: string[] };
    };
    expect(erBefore.state.partifulSlugs).toContain("customEvent99");
    await fetch(`${fleet.externalRecs.server.origin}/__control/reset`, { method: "POST" });
    const erAfter = (await (await fetch(`${fleet.externalRecs.server.origin}/__control/state`)).json()) as {
      state: { partifulSlugs: string[] };
    };
    expect(erAfter.state.partifulSlugs).not.toContain("customEvent99");

    const serviceOrigins = [
      fleet.blooio.server.origin,
      fleet.cfAccess.server.origin,
      fleet.elizaCloud.server.origin,
      fleet.externalRecs.server.origin,
      fleet.llm.surplus.origin,
      fleet.llm.openai.origin,
      fleet.luma.server.origin,
      fleet.meetup.server.origin,
      fleet.publicEvents.server.origin,
      fleet.r2.server.origin,
      fleet.turnstile.server.origin,
      fleet.twilioVerify.server.origin,
      fleet.venues.google.origin,
      fleet.venues.yelp.origin,
      fleet.webhooksSink.server.origin,
      fleet.workComms.server.origin,
      fleet.workersAi.server.origin,
    ];
    for (const origin of serviceOrigins) {
      const st = (await (await fetch(`${origin}/__control/state`)).json()) as {
        ok: boolean;
        state: Record<string, unknown>;
      };
      expect(st.ok).toBe(true);
      expect(Object.keys(st.state).length).toBeGreaterThan(3);
    }

    const blooioOrigin = fleet.blooio.server.origin;
    const authHeaders = { authorization: `Bearer ${fleet.blooio.apiKey}` };
    await fetch(`${blooioOrigin}/v4/me`, { headers: authHeaders });
    await fetch(`${blooioOrigin}/v4/me`, { headers: { ...authHeaders, "x-vibestack-namespace": "ns-keep" } });
    await fetch(`${blooioOrigin}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "ns-keep" },
      body: JSON.stringify({ path: "/v4/me", status: 503, remaining: 1 }),
    });

    await fetch(`${blooioOrigin}/__control/reset`, { method: "POST" });
    const keepReqs = (await (await fetch(`${blooioOrigin}/__control/requests?namespace=ns-keep`)).json()) as {
      requests: unknown[];
    };
    expect(keepReqs.requests).toHaveLength(1);
    const keepFault = await fetch(`${blooioOrigin}/v4/me`, {
      headers: { ...authHeaders, "x-vibestack-namespace": "ns-keep" },
    });
    expect(keepFault.status).toBe(503);

    const allState = (await (await fetch(`${blooioOrigin}/__control/state?all=true`)).json()) as {
      ok: boolean;
      namespaces: Record<string, unknown>;
    };
    expect(allState.ok).toBe(true);
    expect(Object.keys(allState.namespaces)).toEqual(expect.arrayContaining(["default", "ns-keep"]));

    await fetch(`${blooioOrigin}/__control/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ all: true }),
    });
    const afterAll = (await (await fetch(`${blooioOrigin}/__control/requests?namespace=*`)).json()) as {
      requests: unknown[];
    };
    expect(afterAll.requests).toHaveLength(0);

    await fetch(`${blooioOrigin}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/v4/me", status: 503, remaining: 0 }),
    });
    const zeroArmed = (await (await fetch(`${blooioOrigin}/__control/fault`)).json()) as { armed: unknown[] };
    expect(zeroArmed.armed).toHaveLength(0);

    await fetch(`${blooioOrigin}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/v4", status: 503, remaining: 1 }),
    });
    const exactCheck = await fetch(`${blooioOrigin}/v4/me`, { headers: authHeaders });
    expect(exactCheck.status).toBe(200);
    await fetch(`${blooioOrigin}/__control/fault`, { method: "DELETE" });

    const capped = new TrafficRecorder(3);
    for (let i = 0; i < 5; i += 1) {
      capped.record({
        service: "cap-test",
        method: "GET",
        url: `http://127.0.0.1/${i}`,
        path: `/${i}`,
        query: "",
        requestHeaders: {},
        requestBodyText: "",
        requestBodyBytes: 0,
        status: 200,
        responseHeaders: {},
        responseBodyText: "",
        latencyMs: 1,
        timestampMs: i,
      });
    }
    expect(capped.list("cap-test").map((r) => r.path)).toEqual(["/2", "/3", "/4"]);

    const tlsOrigin = fleet.webhooksSink.httpsServer.origin;
    await fleet.tls.fetch(`${tlsOrigin}/__control/fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/backup/heartbeat", stall: true, remaining: 1 }),
    });
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 80);
    await expect(
      fleet.tls.fetch(`${tlsOrigin}/backup/heartbeat`, { signal: abortCtrl.signal }),
    ).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 80));
    const tlsReqs = (await (await fleet.tls.fetch(`${tlsOrigin}/__control/requests?path=/backup/heartbeat`)).json()) as {
      requests: Array<{ path: string; faultApplied?: string }>;
    };
    expect(tlsReqs.requests.some((r) => r.path === "/backup/heartbeat" && r.faultApplied === "timeout")).toBe(true);
  });

  test("exposes complete offline env vars, stateful work-comms/telemetry/tiles twins, true namespace isolation, and parity endpoints", async () => {
    const env = fleet.env();
    expect(env.PLATFORM_ENV).toBe("dev");
    expect(env.OTP_PROVIDER).toBe("twilio");
    expect(env.NETWORK_CLOUD_AUTH_MODE).toBe("staging-local");
    expect(env.NETWORK_CLOUD_AUTH_API_ORIGIN).toBe(fleet.elizaCloud.origin);
    expect(env.NETWORK_CLOUD_AUTH_LOGIN_ORIGIN).toBe(fleet.elizaCloud.origin);
    expect(env.TELEMETRY_SINK_URL).toBe(fleet.webhooksSink.telemetrySinkUrl);
    expect(env.OBSERVATORY_TILE_URL).toBe(fleet.webhooksSink.tileUrlTemplate);
    expect(env.YELP_MCP_API_KEY).toBeTruthy();
    expect(env.WORK_EMAIL_API_URL).toBe(fleet.workComms.workEmailApiUrl);
    expect(env.WORK_EMAIL_API_KEY).toBe(fleet.workComms.workEmailApiKey);
    expect(env.VIDEO_MEETING_API_URL).toBe(fleet.workComms.videoMeetingApiUrl);
    expect(env.VIDEO_MEETING_API_KEY).toBe(fleet.workComms.videoMeetingApiKey);

    const unauthEmail = await fetch(`${fleet.workComms.workEmailApiUrl}/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: "a@example.test", subject: "Intro", text: "Hi" }),
    });
    expect(unauthEmail.status).toBe(401);

    const sendEmail = await fetch(`${fleet.workComms.workEmailApiUrl}/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${fleet.workComms.workEmailApiKey}`,
        "x-vibestack-namespace": "ns-alpha",
      },
      body: JSON.stringify({ to: "alice@example.test", subject: "Warm intro", text: "Meet Bob" }),
    });
    expect(sendEmail.status).toBe(200);
    const emailData = (await sendEmail.json()) as { ok: boolean; id: string; messageId: string };
    expect(emailData.ok).toBe(true);
    expect(emailData.id).toBeTruthy();

    const bounceRes = await fetch(`${fleet.workComms.workEmailApiUrl}/bounce`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${fleet.workComms.workEmailApiKey}`,
        "x-vibestack-namespace": "ns-alpha",
      },
      body: JSON.stringify({ id: emailData.id, reason: "mailbox_full" }),
    });
    expect(bounceRes.status).toBe(200);

    const createMeeting = await fetch(`${fleet.workComms.videoMeetingApiUrl}/meetings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${fleet.workComms.videoMeetingApiKey}`,
        "x-vibestack-namespace": "ns-beta",
      },
      body: JSON.stringify({ title: "Intro chat", durationMinutes: 30 }),
    });
    expect(createMeeting.status).toBe(201);
    const meeting = (await createMeeting.json()) as { ok: boolean; id: string; url: string };
    expect(meeting.ok).toBe(true);
    expect(meeting.url).toMatch(/^https:\/\/meet\.ntwrk\.party\/room\//);

    const patchMeeting = await fetch(`${fleet.workComms.videoMeetingApiUrl}/meetings/${meeting.id}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${fleet.workComms.videoMeetingApiKey}`,
        "x-vibestack-namespace": "ns-beta",
      },
      body: JSON.stringify({ title: "Intro chat (updated)" }),
    });
    expect(patchMeeting.status).toBe(200);

    const idemSend1 = await fetch(`${fleet.workComms.workEmailApiUrl}/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${fleet.workComms.workEmailApiKey}`,
        "idempotency-key": "wc-idem-1",
        "x-vibestack-namespace": "ns-alpha",
      },
      body: JSON.stringify({ to: "idem@example.test", subject: "Idem", text: "First" }),
    });
    const idemSend2 = await fetch(`${fleet.workComms.workEmailApiUrl}/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${fleet.workComms.workEmailApiKey}`,
        "idempotency-key": "wc-idem-1",
        "x-vibestack-namespace": "ns-alpha",
      },
      body: JSON.stringify({ to: "idem@example.test", subject: "Idem", text: "Second" }),
    });
    expect(idemSend1.status).toBe(200);
    expect(idemSend2.status).toBe(200);
    expect(((await idemSend1.json()) as { id: string }).id).toBe(((await idemSend2.json()) as { id: string }).id);

    fleet.workComms.markRecipientBounced("bounced@example.test", "ns-alpha");
    const bouncedSend = await fetch(`${fleet.workComms.workEmailApiUrl}/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${fleet.workComms.workEmailApiKey}`,
        "x-vibestack-namespace": "ns-alpha",
      },
      body: JSON.stringify({ to: "bounced@example.test", subject: "Will bounce", text: "Hi" }),
    });
    const bouncedJson = (await bouncedSend.json()) as { ok: boolean; bounced: boolean; status: string };
    expect(bouncedJson.ok).toBe(false);
    expect(bouncedJson.bounced).toBe(true);
    expect(bouncedJson.status).toBe("bounced");

    fleet.fault("work-comms", { path: "/work-email/send", status: 503, times: 1 });
    const faultedWorkEmail = await fetch(`${fleet.workComms.workEmailApiUrl}/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${fleet.workComms.workEmailApiKey}`,
      },
      body: JSON.stringify({ to: "retry@example.test", subject: "Faulted", text: "Hi" }),
    });
    expect(faultedWorkEmail.status).toBe(503);
    fleet.clearFaults("work-comms");

    await fetch(`${fleet.workComms.origin}/__control/reset?namespace=ns-alpha`, { method: "POST" });
    const alphaSent = (await (await fetch(`${fleet.workComms.workEmailApiUrl}/sent`, {
      headers: {
        authorization: `Bearer ${fleet.workComms.workEmailApiKey}`,
        "x-vibestack-namespace": "ns-alpha",
      },
    })).json()) as { emails: unknown[] };
    expect(alphaSent.emails).toHaveLength(0);

    const betaMeetings = (await (await fetch(`${fleet.workComms.videoMeetingApiUrl}/meetings`, {
      headers: {
        authorization: `Bearer ${fleet.workComms.videoMeetingApiKey}`,
        "x-vibestack-namespace": "ns-beta",
      },
    })).json()) as { meetings: Array<{ id: string; title: string }> };
    expect(betaMeetings.meetings).toHaveLength(1);
    expect(betaMeetings.meetings[0]!.title).toBe("Intro chat (updated)");

    const workAllState = (await (await fetch(`${fleet.workComms.origin}/__control/state?all=1`)).json()) as {
      ok: boolean;
      namespaces: Record<string, { meetings: number }>;
    };
    expect(workAllState.ok).toBe(true);
    expect(workAllState.namespaces["ns-beta"]?.meetings).toBe(1);

    const telemetryRes = await fetch(fleet.webhooksSink.telemetrySinkUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibestack-namespace": "ns-beta" },
      body: JSON.stringify({ event: "site_visit", path: "/" }),
    });
    expect(telemetryRes.status).toBe(200);

    const tileRes = await fetch(
      fleet.webhooksSink.tileUrlTemplate.replace("{z}", "12").replace("{x}", "1205").replace("{y}", "1539"),
    );
    expect(tileRes.status).toBe(200);
    expect(tileRes.headers.get("content-type")).toBe("image/png");
    const pngBytes = new Uint8Array(await tileRes.arrayBuffer());
    expect(Array.from(pngBytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);

    const legacySend = await fetch(`${fleet.blooio.server.origin}/v1/api/send-message`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${fleet.blooio.apiKey}` },
      body: JSON.stringify({ to: "+12125550199", text: "Legacy send check" }),
    });
    expect(legacySend.status).toBe(201);

    const modelsRes = await fetch(`${fleet.llm.surplusBaseUrl}/models`, {
      headers: { authorization: `Bearer ${fleet.llm.surplusApiKey}` },
    });
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> };
    expect(modelsJson.data.some((m) => m.id === "gpt-6-luna")).toBe(true);

    for (const ds of ["ecmv-9xxi.json", "43nn-pn8j.json", "9s3h-dpkz.json", "hrvs-fxs2.json"]) {
      const dsRes = await fetch(`${fleet.publicEvents.server.origin}/resource/${ds}`);
      expect(dsRes.status).toBe(200);
      const rows = (await dsRes.json()) as unknown[];
      expect(rows.length).toBeGreaterThan(0);
    }

    const ttNoAuth = await fetch(`${fleet.externalRecs.thumbtackBaseUrl}/pros`);
    expect(ttNoAuth.status).toBe(401);
    const ttV2 = await fetch(`${fleet.externalRecs.thumbtackBaseUrl}/pros`, {
      headers: { authorization: `Bearer ${fleet.externalRecs.thumbtackApiToken}` },
    });
    expect(ttV2.status).toBe(200);

    const adzunaGb = await fetch(
      `${fleet.externalRecs.adzunaBaseUrl}/v1/api/jobs/gb/search/2?app_id=${fleet.externalRecs.adzunaAppId}&app_key=${fleet.externalRecs.adzunaAppKey}`,
    );
    expect(adzunaGb.status).toBe(200);
  });

  test("dual-twin wire-contract parity across test/twins and packages/mock-services for all 6 shared services", async () => {
    const mock = await startMockServices({ port: 0, clock: new SimClock(START_MS) });
    try {
      const blooioTwinMe = await fetch(`${fleet.blooio.baseUrl}/me`, {
        headers: { authorization: `Bearer ${fleet.blooio.apiKey}` },
      });
      const blooioMockMe = await fetch(`${mock.url}/blooio/v4/me`, {
        headers: { authorization: `Bearer ${fleet.blooio.apiKey}` },
      });
      expect(blooioTwinMe.status).toBe(200);
      expect(blooioMockMe.status).toBe(200);

      const blooioPayload = JSON.stringify({ to: "+12125550142", text: "Wire parity hello" });
      const blooioSendHeaders = {
        "content-type": "application/json",
        authorization: `Bearer ${fleet.blooio.apiKey}`,
        "idempotency-key": "parity-idem-1",
      };
      const blooioTwinSend = await fetch(`${fleet.blooio.baseUrl}/messages`, {
        method: "POST",
        headers: blooioSendHeaders,
        body: blooioPayload,
      });
      const blooioMockSend = await fetch(`${mock.url}/blooio/v4/messages`, {
        method: "POST",
        headers: blooioSendHeaders,
        body: blooioPayload,
      });
      expect([200, 201, 202]).toContain(blooioTwinSend.status);
      expect([200, 201, 202]).toContain(blooioMockSend.status);
      const blooioTwinBody = (await blooioTwinSend.json()) as Record<string, unknown>;
      const blooioMockBody = (await blooioMockSend.json()) as Record<string, unknown>;
      const blooioTwinData = (blooioTwinBody.data ?? blooioTwinBody) as Record<string, unknown>;
      const blooioMockData = (blooioMockBody.data ?? blooioMockBody) as Record<string, unknown>;
      expect(typeof (blooioTwinData.message_id ?? blooioTwinData.id)).toBe("string");
      expect(typeof (blooioMockData.message_id ?? blooioMockData.id)).toBe("string");

      const cfTwin = await fetch(fleet.cfAccess.certsUrl);
      const cfMock = await fetch(`${mock.url}/cf-access/cdn-cgi/access/certs`);
      expect(cfTwin.status).toBe(200);
      expect(cfMock.status).toBe(200);
      const cfTwinJson = (await cfTwin.json()) as { keys: Array<Record<string, unknown>> };
      const cfMockJson = (await cfMock.json()) as { keys: Array<Record<string, unknown>> };
      expect(Array.isArray(cfTwinJson.keys) && cfTwinJson.keys.length > 0).toBe(true);
      expect(Array.isArray(cfMockJson.keys) && cfMockJson.keys.length > 0).toBe(true);
      for (const field of ["kid", "kty", "alg", "use", "n", "e"]) {
        expect(typeof cfTwinJson.keys[0]![field]).toBe("string");
        expect(typeof cfMockJson.keys[0]![field]).toBe("string");
      }

      const llmHeaders = { "content-type": "application/json", authorization: `Bearer ${fleet.llm.surplusApiKey}` };
      const llmModelsTwin = await fetch(`${fleet.llm.surplusBaseUrl}/models`, { headers: llmHeaders });
      const llmModelsMock = await fetch(`${mock.url}/llm/surplus/v1/models`, { headers: llmHeaders });
      expect(llmModelsTwin.status).toBe(200);
      expect(llmModelsMock.status).toBe(200);
      const llmModelsTwinJson = (await llmModelsTwin.json()) as { data: Array<{ id: string }> };
      const llmModelsMockJson = (await llmModelsMock.json()) as { data: Array<{ id: string }> };
      expect(llmModelsTwinJson.data.some((m) => m.id === "gpt-6-luna")).toBe(true);
      expect(llmModelsMockJson.data.some((m) => m.id === "gpt-6-luna")).toBe(true);

      const chatBody = JSON.stringify({
        model: "gpt-6-luna",
        messages: [{ role: "user", content: "Reply with ok." }],
      });
      const llmChatTwin = await fetch(`${fleet.llm.surplusBaseUrl}/chat/completions`, {
        method: "POST",
        headers: llmHeaders,
        body: chatBody,
      });
      const llmChatMock = await fetch(`${mock.url}/llm/surplus/v1/chat/completions`, {
        method: "POST",
        headers: llmHeaders,
        body: chatBody,
      });
      expect(llmChatTwin.status).toBe(200);
      expect(llmChatMock.status).toBe(200);
      const llmChatTwinJson = (await llmChatTwin.json()) as { choices: Array<{ message: { role: string; content: string } }>; usage: { total_tokens: number } };
      const llmChatMockJson = (await llmChatMock.json()) as { choices: Array<{ message: { role: string; content: string } }>; usage: { total_tokens: number } };
      expect(llmChatTwinJson.choices[0]?.message.role).toBe("assistant");
      expect(llmChatMockJson.choices[0]?.message.role).toBe("assistant");
      expect(typeof llmChatTwinJson.choices[0]?.message.content).toBe("string");
      expect(typeof llmChatMockJson.choices[0]?.message.content).toBe("string");
      expect(typeof llmChatTwinJson.usage.total_tokens).toBe("number");
      expect(typeof llmChatMockJson.usage.total_tokens).toBe("number");

      const placesPayload = JSON.stringify({
        includedTypes: ["cafe"],
        locationRestriction: { circle: { center: { latitude: 40.7282, longitude: -73.9942 }, radius: 1200 } },
      });
      const placesHeaders = {
        "content-type": "application/json",
        "x-goog-api-key": fleet.venues.googleApiKey,
        "x-goog-fieldmask": GOOGLE_PLACES_NEW_FIELD_MASK,
      };
      const placesTwin = await fetch(`${fleet.venues.googleBaseUrl}/places:searchNearby`, {
        method: "POST",
        headers: placesHeaders,
        body: placesPayload,
      });
      const placesMock = await fetch(`${mock.url}/google/places/v1/places:searchNearby`, {
        method: "POST",
        headers: placesHeaders,
        body: placesPayload,
      });
      expect(placesTwin.status).toBe(200);
      expect(placesMock.status).toBe(200);
      const placesTwinJson = (await placesTwin.json()) as { places: unknown[] };
      const placesMockJson = (await placesMock.json()) as { places: unknown[] };
      expect(Array.isArray(placesTwinJson.places) && placesTwinJson.places.length > 0).toBe(true);
      expect(Array.isArray(placesMockJson.places) && placesMockJson.places.length > 0).toBe(true);

      const yelpHeaders = { authorization: `Bearer ${fleet.venues.yelpApiKey}` };
      const yelpQuery = "latitude=40.7282&longitude=-73.9942&term=coffee";
      const yelpTwin = await fetch(`${fleet.venues.yelpBaseUrl}/businesses/search?${yelpQuery}`, { headers: yelpHeaders });
      const yelpMock = await fetch(`${mock.url}/venues/yelp/v3/businesses/search?${yelpQuery}`, { headers: yelpHeaders });
      expect(yelpTwin.status).toBe(200);
      expect(yelpMock.status).toBe(200);
      const yelpTwinJson = (await yelpTwin.json()) as { businesses: unknown[] };
      const yelpMockJson = (await yelpMock.json()) as { businesses: unknown[] };
      expect(Array.isArray(yelpTwinJson.businesses) && yelpTwinJson.businesses.length > 0).toBe(true);
      expect(Array.isArray(yelpMockJson.businesses) && yelpMockJson.businesses.length > 0).toBe(true);

      const alertBody = JSON.stringify({ text: "Wire parity alert check" });
      const sinkTwinAlert = await fetch(fleet.webhooksSink.alertWebhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: alertBody,
      });
      const sinkMockAlert = await fetch(`${mock.url}/ops/alert`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: alertBody,
      });
      expect(sinkTwinAlert.status).toBe(200);
      expect(sinkMockAlert.status).toBe(200);

      const sinkTwinTelemetry = await fetch(fleet.webhooksSink.telemetrySinkUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event: "parity_ping" }),
      });
      const sinkMockTelemetry = await fetch(`${mock.url}/telemetry-sink`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event: "parity_ping" }),
      });
      expect([200, 202]).toContain(sinkTwinTelemetry.status);
      expect([200, 202]).toContain(sinkMockTelemetry.status);

      const clefBody = JSON.stringify({
        content: "Coffee and books in East Village.",
        questions: {
          ordinary: { type: "noul", prompt: "Is this an ordinary safe message?" },
        },
      });
      const clefHeaders = { "content-type": "application/json", authorization: `Bearer ${fleet.workersAi.token}` };
      const waiTwin = await fetch(
        `${fleet.workersAi.baseUrl}/accounts/${fleet.workersAi.accountId}/ai/run/@cf/cloudflare/clef`,
        { method: "POST", headers: clefHeaders, body: clefBody },
      );
      const waiMock = await fetch(
        `${mock.url}/cf/client/v4/accounts/${fleet.workersAi.accountId}/ai/run/@cf/cloudflare/clef`,
        { method: "POST", headers: clefHeaders, body: clefBody },
      );
      expect(waiTwin.status).toBe(200);
      expect(waiMock.status).toBe(200);
      const waiTwinJson = (await waiTwin.json()) as { success: boolean; result: Record<string, unknown> };
      const waiMockJson = (await waiMock.json()) as { success: boolean; result: Record<string, unknown> };
      expect(waiTwinJson.success).toBe(true);
      expect(waiMockJson.success).toBe(true);
      expect(typeof waiTwinJson.result).toBe("object");
      expect(typeof waiMockJson.result).toBe("object");

      const waiNoAuthTwin = await fetch(
        `${fleet.workersAi.baseUrl}/accounts/${fleet.workersAi.accountId}/ai/run/@cf/cloudflare/clef`,
        { method: "POST", headers: { "content-type": "application/json" }, body: clefBody },
      );
      const waiNoAuthMock = await fetch(
        `${mock.url}/cf/client/v4/accounts/${fleet.workersAi.accountId}/ai/run/@cf/cloudflare/clef`,
        { method: "POST", headers: { "content-type": "application/json" }, body: clefBody },
      );
      expect(waiNoAuthTwin.status).toBe(401);
      expect(waiNoAuthMock.status).toBe(401);
    } finally {
      await mock.stop();
    }
  });

  test("Phase 3 dual-twin wire-contract fidelity across all reconciled test/twins services", async () => {
    // 1. CF Access: public_cert alongside public_certs
    const cfCerts = (await (await fetch(fleet.cfAccess.certsUrl)).json()) as {
      public_cert?: { kid: string; cert: string };
      public_certs: Array<{ kid: string; cert: string }>;
    };
    expect(cfCerts.public_cert).toEqual(cfCerts.public_certs[0]);
    expect(cfCerts.public_cert?.cert).toContain("-----BEGIN CERTIFICATE-----");

    // 2. R2 + SigV4: us-east-1 alias, multipart ETag formula, delimiter, ContinuationToken != StartAfter, 400 XAmzContentSHA256Mismatch
    const { backupsBucket } = fleet.r2;
    const usEastStore = new ObjectStore({
      endpoint: fleet.r2.endpoint,
      bucket: backupsBucket.bucket,
      accessKeyId: backupsBucket.accessKeyId,
      secretAccessKey: backupsBucket.secretAccessKey,
      region: "us-east-1",
    });
    await usEastStore.write("dir/a/1.txt", "one", { type: "text/plain" });
    await usEastStore.write("dir/b/2.txt", "two", { type: "text/plain" });
    await usEastStore.write("dir/root.txt", "root", { type: "text/plain" });
    expect(await usEastStore.file("dir/root.txt").text()).toBe("root");

    // Delimiter & ContinuationToken XML via presigned ListObjectsV2
    const listUrl = createPresignedSigV4Url({
      url: `${fleet.r2.endpoint}/${backupsBucket.bucket}?list-type=2&prefix=dir%2F&delimiter=%2F&continuation-token=dir%2Fa`,
      credentials: backupsBucket,
      region: "us-east-1",
      nowMs: clock.now(),
    });
    const listXml = await (await fetch(listUrl)).text();
    expect(listXml).toContain("<Delimiter>/</Delimiter>");
    expect(listXml).toContain("<CommonPrefixes><Prefix>dir/a/</Prefix></CommonPrefixes>");
    expect(listXml).toContain("<CommonPrefixes><Prefix>dir/b/</Prefix></CommonPrefixes>");
    expect(listXml).toContain("<ContinuationToken>dir/a</ContinuationToken>");
    expect(listXml).not.toContain("<StartAfter>");

    // Multipart ETag matches S3/R2 spec: md5(concatRawPartMd5Bytes)-N
    const bigPart = new Uint8Array(8 * 1024 * 1024 + 512);
    bigPart.fill(0x55);
    await usEastStore.write("mp/etag.bin", new Blob([bigPart]), { type: "application/octet-stream" });
    const storedMp = fleet.r2.objects(backupsBucket.bucket).get("mp/etag.bin")!;
    expect(storedMp.etag).toMatch(/^"[a-f0-9]{32}-2"$/);
    const naiveEtag = `"${createHash("md5").update(bigPart).digest("hex")}-2"`;
    expect(storedMp.etag).not.toBe(naiveEtag);

    // Payload hash mismatch returns HTTP 400 XAmzContentSHA256Mismatch
    const amzDate = "20261115T160000Z";
    const badHashRes = await fetch(`${fleet.r2.endpoint}/${backupsBucket.bucket}/bad-hash.txt`, {
      method: "PUT",
      headers: {
        "x-amz-date": amzDate,
        "x-amz-content-sha256": "0".repeat(64),
        authorization: `AWS4-HMAC-SHA256 Credential=${backupsBucket.accessKeyId}/20261115/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${"a".repeat(64)}`,
      },
      body: "mismatch-payload",
    });
    expect(badHashRes.status).toBe(400);
    expect(await badHashRes.text()).toContain("<Code>XAmzContentSHA256Mismatch</Code>");

    // 3. Workers AI: model === "clef-flash", output_tokens === 0, no fabricated confidence
    const clefRawRes = await fetch(
      `${fleet.workersAi.baseUrl}/accounts/${fleet.workersAi.accountId}/ai/run/@cf/cloudflare/clef-flash`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${fleet.workersAi.token}`,
        },
        body: JSON.stringify({
          state: "Safe coffee meetup",
          questions: { "gate.one_adult": { type: "noul", instructions: "One adult?" } },
        }),
      },
    );
    expect(clefRawRes.status).toBe(200);
    const clefJson = (await clefRawRes.json()) as {
      result: { model: string; answers: Record<string, Record<string, unknown>>; usage: { output_tokens: number } };
    };
    expect(clefJson.result.model).toBe("clef-flash");
    expect(clefJson.result.usage.output_tokens).toBe(0);
    expect("confidence" in clefJson.result.answers["gate.one_adult"]!).toBe(false);

    // 4. Turnstile: metadata.result_with_testing_key, action/cdata, idempotency_key
    const tsVerify1 = (await (
      await fetch(fleet.turnstile.verifyUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          secret: fleet.turnstile.defaultSecret,
          response: "tok-idem-check-1",
          action: "otp_start",
          cdata: "app:ntwrk",
          idempotency_key: "11111111-1111-4111-8111-111111111111",
        }),
      })
    ).json()) as { success: boolean; action?: string; cdata?: string; metadata?: { result_with_testing_key: boolean } };
    expect(tsVerify1).toMatchObject({
      success: true,
      action: "otp_start",
      cdata: "app:ntwrk",
      metadata: { result_with_testing_key: true },
    });
    const tsVerifyReplay = (await (
      await fetch(fleet.turnstile.verifyUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          secret: fleet.turnstile.defaultSecret,
          response: "tok-idem-check-1",
          idempotency_key: "11111111-1111-4111-8111-111111111111",
        }),
      })
    ).json()) as { success: boolean; action?: string };
    expect(tsVerifyReplay.success).toBe(true);
    expect(tsVerifyReplay.action).toBe("otp_start");

    // 5. Venues: Yelp search omits hours (detail keeps hours), nested Google FieldMask, geo/type filters, Yelp MCP lifecycle + yelp_agent
    const yelpSearch = (await (
      await fetch(`${fleet.venues.yelpBaseUrl}/businesses/search?latitude=40.73&longitude=-74.0&radius=5000`, {
        headers: { authorization: `Bearer ${fleet.venues.yelpApiKey}` },
      })
    ).json()) as { businesses: Array<Record<string, unknown>>; region?: { center: { latitude: number } } };
    expect(yelpSearch.businesses.length).toBeGreaterThanOrEqual(2);
    expect(yelpSearch.businesses.every((b) => !("hours" in b))).toBe(true);
    expect(yelpSearch.region?.center.latitude).toBe(40.73);
    const yelpDetail = (await (
      await fetch(`${fleet.venues.yelpBaseUrl}/businesses/twin-yelp-cafe-01`, {
        headers: { authorization: `Bearer ${fleet.venues.yelpApiKey}` },
      })
    ).json()) as { hours?: unknown[] };
    expect(Array.isArray(yelpDetail.hours) && yelpDetail.hours.length > 0).toBe(true);

    const nestedMaskRes = (await (
      await fetch(`${fleet.venues.googleBaseUrl}/places:searchNearby`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": fleet.venues.googleApiKey,
          "x-goog-fieldmask": "places.displayName.text,places.accessibilityOptions.wheelchairAccessibleEntrance",
        },
        body: JSON.stringify({
          includedTypes: ["book_store"],
          locationRestriction: { circle: { center: { latitude: 40.7291, longitude: -73.9845 }, radius: 500 } },
        }),
      })
    ).json()) as { places: Array<Record<string, Record<string, unknown>>> };
    expect(nestedMaskRes.places).toHaveLength(1);
    expect(nestedMaskRes.places[0]!.displayName).toEqual({ text: "Twin Page Bookstore Cafe" });
    expect(nestedMaskRes.places[0]!.accessibilityOptions).toEqual({ wheelchairAccessibleEntrance: true });

    const yelpMcpInit = await fetch(fleet.venues.yelpMcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${fleet.venues.yelpApiKey}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(yelpMcpInit.status).toBe(200);
    expect(yelpMcpInit.headers.get("mcp-session-id")).toBeTruthy();
    const yelpMcpTools = (await (
      await fetch(fleet.venues.yelpMcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fleet.venues.yelpApiKey}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      })
    ).json()) as { result: { tools: Array<{ name: string }> } };
    expect(yelpMcpTools.result.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["yelp_agent", "yelp_venue_tiebreak"]));
    const yelpAgentCall = (await (
      await fetch(fleet.venues.yelpMcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fleet.venues.yelpApiKey}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "yelp_agent", arguments: { query: "coffee" } },
        }),
      })
    ).json()) as { result: { structuredContent: { businesses: unknown[] } } };
    expect(yelpAgentCall.result.structuredContent.businesses.length).toBeGreaterThan(0);

    // 6. Work-Comms: Daily /v1/rooms + 41-char validation + /v1/meeting-tokens + nested Resend data.bounce & email.delivery_delayed
    const longRoomRes = await fetch(`${fleet.workComms.origin}/v1/rooms`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${fleet.workComms.videoMeetingApiKey}` },
      body: JSON.stringify({ name: `ntwrk-${"a".repeat(45)}`, privacy: "private" }),
    });
    expect(longRoomRes.status).toBe(400);
    const dailyRoomRes = await fetch(`${fleet.workComms.origin}/v1/rooms`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${fleet.workComms.videoMeetingApiKey}` },
      body: JSON.stringify({ name: "ntwrk-intro-42", privacy: "private", properties: { max_participants: 4 } }),
    });
    expect(dailyRoomRes.status).toBe(200);
    expect(((await dailyRoomRes.json()) as { url: string }).url).toBe("https://ntwrk.daily.co/ntwrk-intro-42");
    const tokenRes = await fetch(`${fleet.workComms.origin}/v1/meeting-tokens`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${fleet.workComms.videoMeetingApiKey}` },
      body: JSON.stringify({ properties: { room_name: "ntwrk-intro-42", user_name: "Maya" } }),
    });
    expect(tokenRes.status).toBe(200);
    expect(((await tokenRes.json()) as { token: string }).token).toMatch(/^eyJ/);

    const delayRes = (await (
      await fetch(`${fleet.workComms.workEmailApiUrl}/bounce`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fleet.workComms.workEmailApiKey}` },
        body: JSON.stringify({ email: "soft@example.test", eventType: "email.delivery_delayed", reason: "mailbox_full" }),
      })
    ).json()) as { event: { type: string; data: { to: string[]; bounce: { type: string; subType: string; message: string } } } };
    expect(delayRes.event.type).toBe("email.delivery_delayed");
    expect(delayRes.event.data.to).toEqual(["soft@example.test"]);
    expect(delayRes.event.data.bounce).toMatchObject({ type: "Transient", subType: "MailboxFull", message: "mailbox_full" });

    // 7. Webhooks Sink: Slack incoming webhook returns text/plain "ok"
    const slackRes = await fetch(`${fleet.webhooksSink.server.origin}/services/T000/B000/XXX`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Slack alert" }),
    });
    expect(slackRes.status).toBe(200);
    expect(slackRes.headers.get("content-type")).toContain("text/plain");
    expect(await slackRes.text()).toBe("ok");

    // 8. External-recs: Indeed MCP initialize/location/query/structuredContent, RentAHuman 18% fee/charge, GitHub summary vs detail, HN full envelope + tags/numericFilters, Adzuna redirect_url
    const indeedInit = await fetch(fleet.externalRecs.indeedMcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${fleet.externalRecs.indeedMcpToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(indeedInit.status).toBe(200);
    const indeedSearch = (await (
      await fetch(fleet.externalRecs.indeedMcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fleet.externalRecs.indeedMcpToken}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "search_jobs", arguments: { query: "systems", location: "New York, NY" } },
        }),
      })
    ).json()) as { result: { structuredContent: { results: Array<{ job_key: string; snippet: string }> } } };
    expect(indeedSearch.result.structuredContent.results[0]?.job_key).toBe("indeed_twin_job_01");
    expect(indeedSearch.result.structuredContent.results[0]?.snippet).toContain("New York, NY");

    const rahCreate = (await (
      await fetch(fleet.externalRecs.rentahumanMcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "create_bounty",
            arguments: {
              title: "Cafe check",
              description: "Check QR card",
              location: { city: "nyc" },
              pay: { type: "fixed", amount: 10_000 },
            },
          },
        }),
      })
    ).json()) as { result: { structuredContent: { charge: { amount: number; currency: string }; bountyId: string } } };
    expect(rahCreate.result.structuredContent.charge).toEqual({ amount: 11_800, currency: "usd" });

    const ghSearch = (await (
      await fetch(`${fleet.externalRecs.githubBaseUrl}/search/users?q=builder+location:NYC`)
    ).json()) as { incomplete_results: boolean; items: Array<Record<string, unknown>> };
    expect(ghSearch.incomplete_results).toBe(false);
    expect(ghSearch.items.length).toBeGreaterThan(0);
    expect("bio" in ghSearch.items[0]!).toBe(false);
    expect("hireable" in ghSearch.items[0]!).toBe(false);
    const ghDetail = (await (
      await fetch(`${fleet.externalRecs.githubBaseUrl}/users/builder-nyc-oss`)
    ).json()) as { hireable: boolean; bio: string };
    expect(ghDetail.hireable).toBe(true);
    expect(ghDetail.bio).toContain("open to work");

    const hnStory = (await (
      await fetch(`${fleet.externalRecs.hnAlgoliaUrl}/api/v1/search_by_date?tags=(story,ask_hn)&query=Who+wants+to+be+hired`)
    ).json()) as { nbHits: number; exhaustiveNbHits: boolean; hits: Array<{ objectID: string; _tags: string[] }> };
    expect(hnStory.exhaustiveNbHits).toBe(true);
    expect(hnStory.nbHits).toBe(1);
    expect(hnStory.hits[0]?.objectID).toBe("43001001");
    const hnFutureFiltered = (await (
      await fetch(`${fleet.externalRecs.hnAlgoliaUrl}?tags=comment&numericFilters=created_at_i>${Math.floor(clock.now() / 1000) + 10_000}`)
    ).json()) as { nbHits: number; hits: unknown[] };
    expect(hnFutureFiltered.nbHits).toBe(0);
    expect(hnFutureFiltered.hits).toHaveLength(0);

    const adzRaw = (await (
      await fetch(
        `${fleet.externalRecs.adzunaBaseUrl}/v1/api/jobs/us/search/1?app_id=${fleet.externalRecs.adzunaAppId}&app_key=${fleet.externalRecs.adzunaAppKey}`,
      )
    ).json()) as { count: number; results: Array<{ redirect_url: string; salary_min: number }> };
    expect(adzRaw.count).toBe(1);
    expect(adzRaw.results[0]?.redirect_url).toContain("https://www.adzuna.com/land/ad/");

    // 9. Luma & Meetup: Luma /v1/calendars/events/list, 2-step cancel, { guest: {...} }; Meetup eventSearch & cancelEvent
    const lumaList = (await (
      await fetch(`${fleet.luma.baseUrl}/v1/calendars/events/list`, {
        headers: { "x-luma-api-key": fleet.luma.apiKey },
      })
    ).json()) as { entries: Array<{ api_id: string }> };
    expect(lumaList.entries.length).toBeGreaterThanOrEqual(2);
    const lumaCancelReq = (await (
      await fetch(`${fleet.luma.baseUrl}/v1/events/cancel/request`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-luma-api-key": fleet.luma.apiKey },
        body: JSON.stringify({ event_id: "evt_luma_cal_nyc_1" }),
      })
    ).json()) as { cancellation_token: string };
    expect(lumaCancelReq.cancellation_token).toBeTruthy();
    const lumaCancelDo = (await (
      await fetch(`${fleet.luma.baseUrl}/v1/events/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-luma-api-key": fleet.luma.apiKey },
        body: JSON.stringify({ event_id: "evt_luma_cal_nyc_1", cancellation_token: lumaCancelReq.cancellation_token }),
      })
    ).json()) as { ok: boolean; status: string };
    expect(lumaCancelDo).toMatchObject({ ok: true, status: "cancelled" });

    const meetupCreated = await dispatchMeetupCreateEvent(SAMPLE_DRAFT, "nyc-friends", fleet.meetup.oauthAccessToken, {
      allowLiveNetwork: true,
      env: devEnv(),
    });
    expect(meetupCreated.ok).toBe(true);
    const meetupEvSearch = (await (
      await fetch(fleet.meetup.graphqlUrl, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fleet.meetup.oauthAccessToken}` },
        body: JSON.stringify({
          query: "query ($filter: EventSearchFilter!, $first: Int) { eventSearch(filter: $filter, first: $first) { edges { node { id title rsvps { totalCount } } } } }",
          variables: { filter: { query: "coffee" }, first: 5 },
        }),
      })
    ).json()) as { data: { eventSearch: { edges: Array<{ node: { id: string } }> } } };
    expect(meetupEvSearch.data.eventSearch.edges.length).toBeGreaterThan(0);
    if (meetupCreated.ok) {
      const meetupCancel = (await (
        await fetch(fleet.meetup.graphqlUrl, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${fleet.meetup.oauthAccessToken}` },
          body: JSON.stringify({
            query: "mutation ($input: CancelEventInput!) { cancelEvent(input: $input) { event { id status } errors { code message } } }",
            variables: { input: { eventId: meetupCreated.eventExternalId } },
          }),
        })
      ).json()) as { data: { cancelEvent: { event: { status: string }; errors: unknown[] } } };
      expect(meetupCancel.data.cancelEvent.event.status).toBe("CANCELLED");
      expect(meetupCancel.data.cancelEvent.errors).toEqual([]);
    }

    // 10. Blooio: optional Idempotency-Key + /v4/numbers + queued status
    const blooioNums = await fetch(`${fleet.blooio.baseUrl}/numbers`, {
      headers: { authorization: `Bearer ${fleet.blooio.apiKey}` },
    });
    expect(blooioNums.status).toBe(200);
    const blooioNoIdem = await fetch(`${fleet.blooio.baseUrl}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${fleet.blooio.apiKey}` },
      body: JSON.stringify({ to: "+12125550177", text: "No idempotency header required" }),
    });
    expect(blooioNoIdem.status).toBe(201);
    expect(((await blooioNoIdem.json()) as { data: { status: string } }).data.status).toBe("queued");

    // 11. LLM: logprobs: null, system_fingerprint: null, Surplus vs OpenAI field parity
    const [surplusRaw, openaiRaw] = await Promise.all([
      fetch(`${fleet.llm.surplusBaseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fleet.llm.surplusApiKey}` },
        body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "ok" }] }),
      }),
      fetch(`${fleet.llm.openaiBaseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${fleet.llm.openaiApiKey}` },
        body: JSON.stringify({ model: "gpt-6-luna", messages: [{ role: "user", content: "ok" }] }),
      }),
    ]);
    const surplusJson = (await surplusRaw.json()) as Record<string, any>;
    const openaiJson = (await openaiRaw.json()) as Record<string, any>;
    expect(surplusJson.system_fingerprint).toBeNull();
    expect(openaiJson.system_fingerprint).toBeNull();
    expect(surplusJson.choices[0].logprobs).toBeNull();
    expect(openaiJson.choices[0].logprobs).toBeNull();
    expect("obfuscation" in surplusJson).toBe(true);
    expect("obfuscation" in openaiJson).toBe(false);
    expect("cache_write_tokens" in surplusJson.usage.prompt_tokens_details).toBe(true);
    expect("cache_write_tokens" in openaiJson.usage.prompt_tokens_details).toBe(false);
  });
});
