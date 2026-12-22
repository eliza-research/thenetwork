import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, test } from "vitest";
import { SQL } from "@thenetwork/core/runtime/postgres";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import {
  agePolicySummary,
  allowMinorsFromEnv,
  canEnterLaneUnderLaunchPolicy,
  canJoinUnderLaunchPolicy,
  canMatchTeenIntrosUnderLaunchPolicy,
  DEFAULT_ALLOW_MINORS,
  minJoinAgeForPolicy,
  requiresAgeVerification,
} from "../src/age-launch-policy.ts";
import {
  createIdentityVerificationSession,
  createMemoryStripeIdentityStore,
  createPgStripeIdentityStore,
  handleStripeIdentityHttpRequest,
  handleStripeIdentityWebhookEvent,
  signStripeIdentityWebhookPayload,
  STRIPE_IDENTITY_START_PATH,
  STRIPE_IDENTITY_WEBHOOK_PATH,
  verifiedDobToBirthKey,
  verifyStripeIdentityWebhookSignature,
  type StripeIdentityWebhookEvent,
} from "../service/stripe-identity.ts";

const NOW_MS = Date.UTC(2026, 11, 21, 18, 0, 0); // 2026-12-21T18:00:00Z
const NOW_SEC = Math.floor(NOW_MS / 1000);
const WEBHOOK_SECRET = "whsec_test_stripe_identity_0123456789abcdef";

function makeVerifiedEvent(opts: {
  id?: string;
  sessionId?: string;
  personId?: string;
  dob?: { year: number; month: number; day: number } | null;
  type?: string;
}): StripeIdentityWebhookEvent {
  return {
    id: opts.id ?? "evt_test_1",
    type: opts.type ?? "identity.verification_session.verified",
    created: NOW_SEC,
    data: {
      object: {
        id: opts.sessionId ?? "vs_test_123",
        status: opts.type?.endsWith(".canceled")
          ? "canceled"
          : opts.type?.endsWith(".requires_input")
            ? "requires_input"
            : "verified",
        metadata: opts.personId === undefined ? { person_id: "person-1" } : { person_id: opts.personId },
        ...(opts.dob !== undefined ? { verified_outputs: { dob: opts.dob } } : {}),
      },
    },
  };
}

describe("age-launch-policy (v1 18+ launch default)", () => {
  test("defaults to 18+ adults only unless NETWORK_ALLOW_MINORS=1", () => {
    expect(DEFAULT_ALLOW_MINORS).toBe(false);
    expect(allowMinorsFromEnv({})).toBe(false);
    expect(allowMinorsFromEnv({ NETWORK_ALLOW_MINORS: "0" })).toBe(false);
    expect(allowMinorsFromEnv({ NETWORK_ALLOW_MINORS: "false" })).toBe(false);
    expect(allowMinorsFromEnv({ NETWORK_ALLOW_MINORS: "1" })).toBe(true);
    expect(allowMinorsFromEnv({ NETWORK_ALLOW_MINORS: "true" })).toBe(true);
    expect(minJoinAgeForPolicy(false)).toBe(18);
    expect(minJoinAgeForPolicy(true)).toBe(13);
    expect(canMatchTeenIntrosUnderLaunchPolicy({})).toBe(false);
    expect(canMatchTeenIntrosUnderLaunchPolicy({ NETWORK_ALLOW_MINORS: "1" })).toBe(true);
  });

  test("enforces lane eligibility across ages and env settings", () => {
    // Under 18+ default: 16yo blocked everywhere, 18yo allowed everywhere
    expect(canJoinUnderLaunchPolicy(16, {})).toBe(false);
    expect(canJoinUnderLaunchPolicy(18, {})).toBe(true);
    expect(canEnterLaneUnderLaunchPolicy(16, "friendship", {})).toBe(false);
    expect(canEnterLaneUnderLaunchPolicy(16, "ntwrk", {})).toBe(false);
    expect(canEnterLaneUnderLaunchPolicy(16, "love", {})).toBe(false);
    expect(canEnterLaneUnderLaunchPolicy(16, "career", {})).toBe(false);

    // With NETWORK_ALLOW_MINORS=1: 13-17 allowed in friendship/ntwrk ONLY, never dating or work; <13 always blocked
    const allowEnv = { NETWORK_ALLOW_MINORS: "1" };
    expect(canJoinUnderLaunchPolicy(12, allowEnv)).toBe(false);
    expect(canJoinUnderLaunchPolicy(16, allowEnv)).toBe(true);
    expect(canEnterLaneUnderLaunchPolicy(12, "friendship", allowEnv)).toBe(false);
    expect(canEnterLaneUnderLaunchPolicy(16, "friendship", allowEnv)).toBe(true);
    expect(canEnterLaneUnderLaunchPolicy(16, "ntwrk", allowEnv)).toBe(true);
    expect(canEnterLaneUnderLaunchPolicy(16, "love", allowEnv)).toBe(false);
    expect(canEnterLaneUnderLaunchPolicy(16, "career", allowEnv)).toBe(false);
    expect(canEnterLaneUnderLaunchPolicy(24, "love", allowEnv)).toBe(true);

    expect(agePolicySummary({})).toMatchObject({
      allowMinors: false,
      minJoinAge: 18,
      minDatingAge: 18,
      minWorkAge: 18,
      teenFriendshipIntrosAllowed: false,
    });
    expect(requiresAgeVerification({ age: 19, app: "friendship", requireYoungAdultStepUp: true })).toBe(true);
    expect(requiresAgeVerification({ age: 25, app: "friendship", requireYoungAdultStepUp: true })).toBe(false);
    expect(requiresAgeVerification({ age: 25, app: "love" })).toBe(true);
  });
});

describe("stripe-identity API client and webhook signature verification", () => {
  test("createIdentityVerificationSession sends live-capture + selfie form payload to Stripe API", async () => {
    const captured: { url: string; method: string; headers: Headers; body: string }[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      captured.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: String(init?.body ?? ""),
      });
      return new Response(JSON.stringify({
        id: "vs_1TestSession",
        url: "https://verify.stripe.com/start/test_abc",
        status: "requires_input",
        livemode: false,
      }), { status: 200, headers: { "content-type": "application/json" } });
    };

    const res = await createIdentityVerificationSession({
      stripeSecretKey: "sk_test_0123456789",
      personId: "person-abc",
      returnUrl: "https://ntwrk.party/verify/done",
      appId: "love",
      memberId: "love_m1",
      idempotencyKey: "idem-1",
      fetchFn: mockFetch,
    });

    expect(res).toEqual({
      sessionId: "vs_1TestSession",
      url: "https://verify.stripe.com/start/test_abc",
      status: "requires_input",
      livemode: false,
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe("https://api.stripe.com/v1/identity/verification_sessions");
    expect(captured[0]!.method).toBe("POST");
    expect(captured[0]!.headers.get("authorization")).toBe("Bearer sk_test_0123456789");
    expect(captured[0]!.headers.get("idempotency-key")).toBe("idem-1");
    const params = new URLSearchParams(captured[0]!.body);
    expect(params.get("type")).toBe("document");
    expect(params.get("options[document][require_live_capture]")).toBe("true");
    expect(params.get("options[document][require_matching_selfie]")).toBe("true");
    expect(params.get("return_url")).toBe("https://ntwrk.party/verify/done");
    expect(params.get("metadata[person_id]")).toBe("person-abc");
    expect(params.get("metadata[app_id]")).toBe("love");
    expect(params.get("metadata[member_id]")).toBe("love_m1");
  });

  test("verifyStripeIdentityWebhookSignature validates HMAC-SHA256, rejects invalid/stale sigs, and supports rotation", () => {
    const raw = JSON.stringify(makeVerifiedEvent({ dob: { year: 1995, month: 4, day: 12 } }));
    const validSig = signStripeIdentityWebhookPayload(raw, WEBHOOK_SECRET, NOW_SEC);
    expect(verifyStripeIdentityWebhookSignature(raw, validSig, WEBHOOK_SECRET, NOW_MS)).toEqual({
      ok: true,
      timestampSec: NOW_SEC,
    });

    // Multi-v1 rotation header succeeds when any v1 matches
    const rotated = `t=${NOW_SEC},v1=${"0".repeat(64)},${validSig.split(",")[1]}`;
    expect(verifyStripeIdentityWebhookSignature(raw, rotated, WEBHOOK_SECRET, NOW_MS)).toEqual({
      ok: true,
      timestampSec: NOW_SEC,
    });

    // Tampered body -> invalid_signature
    expect(verifyStripeIdentityWebhookSignature(raw + " ", validSig, WEBHOOK_SECRET, NOW_MS)).toEqual({
      ok: false,
      reason: "invalid_signature",
    });

    // Wrong secret -> invalid_signature
    expect(verifyStripeIdentityWebhookSignature(raw, validSig, "whsec_wrong", NOW_MS)).toEqual({
      ok: false,
      reason: "invalid_signature",
    });

    // Stale timestamp (> 5 minutes old) -> stale_timestamp
    const staleSig = signStripeIdentityWebhookPayload(raw, WEBHOOK_SECRET, NOW_SEC - 301);
    expect(verifyStripeIdentityWebhookSignature(raw, staleSig, WEBHOOK_SECRET, NOW_MS)).toEqual({
      ok: false,
      reason: "stale_timestamp",
    });

    // Future timestamp (> 5 minutes ahead) -> stale_timestamp
    const futureSig = signStripeIdentityWebhookPayload(raw, WEBHOOK_SECRET, NOW_SEC + 301);
    expect(verifyStripeIdentityWebhookSignature(raw, futureSig, WEBHOOK_SECRET, NOW_MS)).toEqual({
      ok: false,
      reason: "stale_timestamp",
    });

    // Missing / malformed headers
    expect(verifyStripeIdentityWebhookSignature(raw, null, WEBHOOK_SECRET, NOW_MS)).toEqual({
      ok: false,
      reason: "missing_header",
    });
    expect(verifyStripeIdentityWebhookSignature(raw, "v1=abc", WEBHOOK_SECRET, NOW_MS)).toEqual({
      ok: false,
      reason: "malformed_header",
    });
  });

  test("verifiedDobToBirthKey rejects invalid calendar dates and future dates", () => {
    expect(verifiedDobToBirthKey({ year: 2000, month: 2, day: 29 }, NOW_MS)).toBe(20000229);
    expect(verifiedDobToBirthKey({ year: 2001, month: 2, day: 29 }, NOW_MS)).toBeNull();
    expect(verifiedDobToBirthKey({ year: 2027, month: 1, day: 1 }, NOW_MS)).toBeNull();
    expect(verifiedDobToBirthKey(null, NOW_MS)).toBeNull();
  });
});

describe("handleStripeIdentityWebhookEvent — age, spoofing, launch policy & idempotency", () => {
  test("verified adult >=18 writes verify:liveness:pass + verify:age:pass with zero raw PII", async () => {
    const store = createMemoryStripeIdentityStore({
      membersByPerson: {
        "person-adult": [
          { appId: "love", memberId: "love_1", claimedAge: 28 },
          { appId: "friendship", memberId: "fr_1", claimedAge: 28 },
        ],
      },
    });
    const event = makeVerifiedEvent({
      sessionId: "vs_adult_1",
      personId: "person-adult",
      dob: { year: 1998, month: 6, day: 15 },
    });

    const out = await handleStripeIdentityWebhookEvent({ event, store, nowMs: NOW_MS, env: {} });
    expect(out).toMatchObject({
      handled: true,
      duplicate: false,
      outcome: "verified_adult",
      verifiedAge: 28,
      ageTag: "verify:age:pass",
      livenessTag: "verify:liveness:pass",
      allowsDating: true,
      allowsWork: true,
      allowsAdultFriendship: true,
      allowsTeenFriendship: false,
    });
    expect(store.facets.get("love:love_1:verify:age")?.result).toBe("pass");
    expect(store.facets.get("love:love_1:verify:liveness")?.result).toBe("pass");
    expect(store.facets.get("friendship:fr_1:verify:age")?.result).toBe("pass");
    expect(store.facets.get("friendship:fr_1:verify:liveness")?.result).toBe("pass");
    // Ensure zero DOB/PII leaked into stored facet values
    for (const facet of store.facets.values()) {
      expect(facet.value).not.toContain("1998");
      expect(facet.value).not.toContain("06");
    }
  });

  test("verified minor 13-17 is rejected under 18+ default, and when minors allowed writes friendship pass ONLY (never dating/work)", async () => {
    // Under v1 18+ launch default (NETWORK_ALLOW_MINORS unset)
    const launchStore = createMemoryStripeIdentityStore({
      membersByPerson: {
        "person-teen": [{ appId: "friendship", memberId: "fr_teen", claimedAge: 16 }],
      },
    });
    const teenEvent = makeVerifiedEvent({
      sessionId: "vs_teen_1",
      personId: "person-teen",
      dob: { year: 2010, month: 5, day: 10 }, // age 16 on 2026-12-21
    });

    const launchRes = await handleStripeIdentityWebhookEvent({
      event: teenEvent,
      store: launchStore,
      nowMs: NOW_MS,
      env: {},
    });
    expect(launchRes).toMatchObject({
      outcome: "minor_disallowed_at_launch",
      verifiedAge: 16,
      ageTag: "verify:age:fail",
      livenessTag: null,
      allowsDating: false,
      allowsWork: false,
      allowsAdultFriendship: false,
      allowsTeenFriendship: false,
    });
    expect(launchStore.facets.get("friendship:fr_teen:verify:age")?.result).toBe("fail");
    expect(launchStore.facets.get("friendship:fr_teen:verify:liveness")).toBeUndefined();

    // With NETWORK_ALLOW_MINORS=1: writes pass for friendship, FAIL for love/career (never unlocks dating/work)
    const teenStore = createMemoryStripeIdentityStore({
      membersByPerson: {
        "person-teen": [
          { appId: "friendship", memberId: "fr_teen", claimedAge: 16 },
          { appId: "love", memberId: "love_teen", claimedAge: 16 },
          { appId: "career", memberId: "car_teen", claimedAge: 16 },
        ],
      },
    });
    const teenRes = await handleStripeIdentityWebhookEvent({
      event: teenEvent,
      store: teenStore,
      nowMs: NOW_MS,
      env: { NETWORK_ALLOW_MINORS: "1" },
    });
    expect(teenRes).toMatchObject({
      outcome: "verified_minor",
      verifiedAge: 16,
      ageTag: "verify:age:pass",
      livenessTag: "verify:liveness:pass",
      allowsDating: false,
      allowsWork: false,
      allowsAdultFriendship: false,
      allowsTeenFriendship: true,
    });
    expect(teenStore.facets.get("friendship:fr_teen:verify:age")?.result).toBe("pass");
    expect(teenStore.facets.get("friendship:fr_teen:verify:liveness")?.result).toBe("pass");
    expect(teenStore.facets.get("love:love_teen:verify:age")?.result).toBe("fail");
    expect(teenStore.facets.get("career:car_teen:verify:age")?.result).toBe("fail");
  });

  test("lying minor (claimed adult, verified DOB < 18) writes verify:age:fail and blocks adult matching", async () => {
    const store = createMemoryStripeIdentityStore({
      membersByPerson: {
        "person-liar": [
          { appId: "love", memberId: "love_liar", claimedAge: 19 },
          { appId: "friendship", memberId: "fr_liar", claimedAge: 19 },
        ],
      },
    });
    const event = makeVerifiedEvent({
      sessionId: "vs_liar_1",
      personId: "person-liar",
      dob: { year: 2010, month: 3, day: 1 }, // verified 16, claimed 19
    });

    const out = await handleStripeIdentityWebhookEvent({
      event,
      store,
      nowMs: NOW_MS,
      env: { NETWORK_ALLOW_MINORS: "1" }, // even with minors allowed, adult-claim spoof fails closed!
    });
    expect(out).toMatchObject({
      outcome: "age_spoof_minor",
      verifiedAge: 16,
      ageTag: "verify:age:fail",
      livenessTag: null,
      allowsDating: false,
      allowsWork: false,
      allowsAdultFriendship: false,
      allowsTeenFriendship: false,
    });
    expect(store.facets.get("love:love_liar:verify:age")?.result).toBe("fail");
    expect(store.facets.get("friendship:fr_liar:verify:age")?.result).toBe("fail");
    expect(store.lowestAgeByPerson.get("person-liar")).toBe(16);
  });

  test("adult poser (claimed teen, verified DOB >= 18) writes verify:age:fail and blocks teen matching", async () => {
    const store = createMemoryStripeIdentityStore({
      membersByPerson: {
        "person-poser": [{ appId: "friendship", memberId: "fr_poser", claimedAge: 15 }],
      },
    });
    const event = makeVerifiedEvent({
      sessionId: "vs_poser_1",
      personId: "person-poser",
      dob: { year: 1995, month: 8, day: 20 }, // verified 31, claimed 15
    });

    const out = await handleStripeIdentityWebhookEvent({
      event,
      store,
      nowMs: NOW_MS,
      env: { NETWORK_ALLOW_MINORS: "1" },
    });
    expect(out).toMatchObject({
      outcome: "age_spoof_poser",
      verifiedAge: 31,
      ageTag: "verify:age:fail",
      allowsTeenFriendship: false,
      allowsAdultFriendship: false,
    });
    expect(store.facets.get("friendship:fr_poser:verify:age")?.result).toBe("fail");
  });

  test("under-13 writes verify:age:fail + verify:liveness:fail and blocks all matching", async () => {
    const store = createMemoryStripeIdentityStore({
      membersByPerson: {
        "person-child": [{ appId: "friendship", memberId: "fr_child", claimedAge: 14 }],
      },
    });
    const event = makeVerifiedEvent({
      sessionId: "vs_child_1",
      personId: "person-child",
      dob: { year: 2015, month: 1, day: 10 }, // verified 11
    });

    const out = await handleStripeIdentityWebhookEvent({
      event,
      store,
      nowMs: NOW_MS,
      env: { NETWORK_ALLOW_MINORS: "1" },
    });
    expect(out).toMatchObject({
      outcome: "under_13",
      verifiedAge: 11,
      ageTag: "verify:age:fail",
      livenessTag: "verify:liveness:fail",
      allowsDating: false,
      allowsWork: false,
      allowsAdultFriendship: false,
      allowsTeenFriendship: false,
    });
    expect(store.facets.get("friendship:fr_child:verify:age")?.result).toBe("fail");
    expect(store.facets.get("friendship:fr_child:verify:liveness")?.result).toBe("fail");
    expect(store.lowestAgeByPerson.get("person-child")).toBe(11);
  });

  test("idempotent on session replay and handles requires_input / canceled without granting pass", async () => {
    const store = createMemoryStripeIdentityStore({
      membersByPerson: {
        "person-idemp": [{ appId: "love", memberId: "love_i", claimedAge: 26 }],
      },
    });

    const reqInput = makeVerifiedEvent({
      id: "evt_req_1",
      sessionId: "vs_idemp_1",
      personId: "person-idemp",
      type: "identity.verification_session.requires_input",
    });
    const r1 = await handleStripeIdentityWebhookEvent({ event: reqInput, store, nowMs: NOW_MS, env: {} });
    expect(r1).toMatchObject({ outcome: "requires_input", duplicate: false, ageTag: null });
    expect(store.facets.size).toBe(0);

    const verified = makeVerifiedEvent({
      id: "evt_ver_2",
      sessionId: "vs_idemp_1",
      personId: "person-idemp",
      dob: { year: 2000, month: 1, day: 5 },
    });
    const r2 = await handleStripeIdentityWebhookEvent({ event: verified, store, nowMs: NOW_MS, env: {} });
    expect(r2).toMatchObject({ outcome: "verified_adult", duplicate: false, ageTag: "verify:age:pass" });

    // Exact replay (or a later stale canceled webhook on an already-terminal session) is idempotent
    const r3 = await handleStripeIdentityWebhookEvent({ event: verified, store, nowMs: NOW_MS + 1000, env: {} });
    expect(r3).toMatchObject({ outcome: "verified_adult", duplicate: true, updatedMembers: [] });

    const lateCancel = makeVerifiedEvent({
      id: "evt_cancel_3",
      sessionId: "vs_idemp_1",
      personId: "person-idemp",
      type: "identity.verification_session.canceled",
    });
    const r4 = await handleStripeIdentityWebhookEvent({ event: lateCancel, store, nowMs: NOW_MS + 2000, env: {} });
    expect(r4).toMatchObject({ outcome: "verified_adult", duplicate: true });
    expect(store.facets.get("love:love_i:verify:age")?.result).toBe("pass");
  });
});

describe("handleStripeIdentityHttpRequest — mounted start & webhook routes", () => {
  test("authenticates POST /api/verify/identity/start and verifies POST /webhooks/stripe-identity", async () => {
    const store = createMemoryStripeIdentityStore({
      membersByPerson: {
        "person-http": [{ appId: "love", memberId: "love_http", claimedAge: 30 }],
      },
    });
    const deps = {
      store,
      stripeSecretKey: "sk_test_http_key",
      stripeWebhookSecret: WEBHOOK_SECRET,
      now: () => NOW_MS,
      env: {},
      authenticateSession: async (req: Request) =>
        req.headers.get("cookie") === "ntwrk_session=valid"
          ? { personId: "person-http", appId: "love" as const, memberId: "love_http" }
          : undefined,
      fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "GET") {
          expect(String(input)).toContain("/v1/identity/verification_sessions/vs_http_1");
          expect(String(input)).toContain("verified_outputs.dob");
          return Response.json({
            id: "vs_http_1",
            status: "verified",
            verified_outputs: { dob: { year: 1996, month: 9, day: 10 } },
          });
        }
        return new Response(JSON.stringify({
          id: "vs_http_1",
          url: "https://verify.stripe.com/start/http_1",
          status: "requires_input",
          livemode: false,
        }), { status: 200 });
      }) as typeof fetch,
    };

    // Unmatched route returns null
    expect(await handleStripeIdentityHttpRequest(new Request("https://api.ntwrk.party/healthz"), deps)).toBeNull();

    // Unauthenticated start -> 401
    const unauth = await handleStripeIdentityHttpRequest(
      new Request(`https://api.ntwrk.party${STRIPE_IDENTITY_START_PATH}`, {
        method: "POST",
        body: JSON.stringify({ returnUrl: "https://slop.date/done" }),
      }),
      deps,
    );
    expect(unauth?.status).toBe(401);

    // Authenticated start -> 200 with session URL
    const started = await handleStripeIdentityHttpRequest(
      new Request(`https://api.ntwrk.party${STRIPE_IDENTITY_START_PATH}`, {
        method: "POST",
        headers: { cookie: "ntwrk_session=valid", "content-type": "application/json" },
        body: JSON.stringify({ returnUrl: "https://slop.date/done" }),
      }),
      deps,
    );
    expect(started?.status).toBe(200);
    expect(await started?.json()).toEqual({
      ok: true,
      sessionId: "vs_http_1",
      url: "https://verify.stripe.com/start/http_1",
      status: "requires_input",
    });

    // Webhook with invalid signature -> 401
    const rawWebhook = JSON.stringify(makeVerifiedEvent({
      id: "evt_http_1",
      sessionId: "vs_http_1",
      personId: "person-http",
    }));
    const badSig = await handleStripeIdentityHttpRequest(
      new Request(`https://api.ntwrk.party${STRIPE_IDENTITY_WEBHOOK_PATH}`, {
        method: "POST",
        headers: { "stripe-signature": `t=${NOW_SEC},v1=${"f".repeat(64)}` },
        body: rawWebhook,
      }),
      deps,
    );
    expect(badSig?.status).toBe(401);

    // Webhook with valid signature -> 200 & writes facets
    const goodSig = await handleStripeIdentityHttpRequest(
      new Request(`https://api.ntwrk.party${STRIPE_IDENTITY_WEBHOOK_PATH}`, {
        method: "POST",
        headers: { "stripe-signature": signStripeIdentityWebhookPayload(rawWebhook, WEBHOOK_SECRET, NOW_SEC) },
        body: rawWebhook,
      }),
      deps,
    );
    expect(goodSig?.status).toBe(200);
    expect(await goodSig?.json()).toMatchObject({
      received: true,
      outcome: "verified_adult",
      ageTag: "verify:age:pass",
      livenessTag: "verify:liveness:pass",
    });
    expect(store.facets.get("love:love_http:verify:age")?.result).toBe("pass");
    expect(store.facets.get("love:love_http:verify:liveness")?.result).toBe("pass");
  });
});

describe.skipIf(!pgAvailable)("createPgStripeIdentityStore (real Postgres + FORCE RLS under network_service & platform_service)", () => {
  const createdUrls: string[] = [];
  afterAll(async () => {
    for (const u of createdUrls) await dropDb(u);
  });

  test("persists facets (on conflict id), enforces app.app_id RLS, tightens lowest_age, and survives restart replay", async () => {
    const url = await migratedDb("stripe_identity_rls");
    createdUrls.push(url);

    const adminSql = new SQL({ url, max: 1 });
    const networkSql = new SQL({ url, max: 1 });
    const platformSql = new SQL({ url, max: 1 });
    try {
      const personId = randomUUID();
      const loveMemberId = `love_${personId}`;
      const frMemberId = `friendship_${personId}`;

      await adminSql`insert into platform.people (id, lowest_age) values (${personId}::uuid, 28)`;
      await adminSql`insert into network.members (id, app_id, name, home_city, account_status, age, person_id)
        values (${loveMemberId}, 'love', 'Alex', 'nyc', 'active', 28, ${personId}::uuid)`;
      await adminSql`insert into network.members (id, app_id, name, home_city, account_status, age, person_id)
        values (${frMemberId}, 'friendship', 'Alex', 'nyc', 'active', 28, ${personId}::uuid)`;

      // Enforce REAL production roles (network_service with FORCE RLS + platform_service)
      await networkSql`set role network_service`;
      await platformSql`set role platform_service`;

      const store1 = createPgStripeIdentityStore({ networkSql, platformSql });

      // 1. Initial adult verification writes facets across both apps under FORCE RLS
      const adultEvent = makeVerifiedEvent({
        id: "evt_pg_1",
        sessionId: "vs_pg_adult_1",
        personId,
        dob: { year: 1998, month: 6, day: 15 },
      });
      const r1 = await handleStripeIdentityWebhookEvent({
        event: adultEvent,
        store: store1,
        nowMs: NOW_MS,
        env: {},
      });
      expect(r1).toMatchObject({
        handled: true,
        duplicate: false,
        outcome: "verified_adult",
        ageTag: "verify:age:pass",
        livenessTag: "verify:liveness:pass",
        updatedMembers: expect.arrayContaining([loveMemberId, frMemberId]),
      });

      // Verify facets persisted with canonical IDs, tags, provenance='vouched', source='staff'
      const savedFacets = await adminSql<{ app_id: string; id: string; tags: string[]; source: string; provenance: string; revision: number }[]>`
        select app_id, id, tags, source, provenance, revision
        from network.facets
        where member_id in (${loveMemberId}, ${frMemberId})
        order by app_id, id`;
      expect(savedFacets).toHaveLength(4);
      for (const row of savedFacets) {
        expect(row.source).toBe("staff");
        expect(row.provenance).toBe("vouched");
        expect(row.revision).toBe(1);
      }

      // 2. Brand-new store instance (empty in-memory map = restart/replica) sees persisted session in network.events -> duplicate=true!
      const store2 = createPgStripeIdentityStore({ networkSql, platformSql });
      const replay = await handleStripeIdentityWebhookEvent({
        event: adultEvent,
        store: store2,
        nowMs: NOW_MS + 5_000,
        env: {},
      });
      expect(replay).toMatchObject({
        handled: true,
        duplicate: true,
        outcome: "verified_adult",
        updatedMembers: [],
      });

      // 3. Upsert test: a second session for the same person triggers `on conflict (id) do update` cleanly & tightens lowest_age!
      const spoofEvent = makeVerifiedEvent({
        id: "evt_pg_2",
        sessionId: "vs_pg_spoof_2",
        personId,
        dob: { year: 2010, month: 4, day: 1 }, // verified 16 vs claimed 28
      });
      const r2 = await handleStripeIdentityWebhookEvent({
        event: spoofEvent,
        store: store2,
        nowMs: NOW_MS + 10_000,
        env: {},
      });
      expect(r2).toMatchObject({
        handled: true,
        duplicate: false,
        outcome: "age_spoof_minor",
        ageTag: "verify:age:fail",
      });

      const updatedAgeFacets = await adminSql<{ id: string; tags: string[]; revision: number }[]>`
        select id, tags, revision from network.facets
        where id in (${`${loveMemberId}:verify:age`}, ${`${frMemberId}:verify:age`})
        order by id`;
      expect(updatedAgeFacets).toHaveLength(2);
      for (const row of updatedAgeFacets) {
        expect(row.tags).toEqual(["verify:age:fail"]);
        expect(row.revision).toBe(2);
      }

      const [personRow] = await adminSql<{ lowest_age: number }[]>`
        select lowest_age from platform.people where id = ${personId}::uuid`;
      expect(personRow?.lowest_age).toBe(16);
    } finally {
      await networkSql.close();
      await platformSql.close();
      await adminSql.close();
    }
  }, 60_000);
});
