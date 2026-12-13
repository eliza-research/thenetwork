// spec/marketingPolicy.md, "Story: Enforce daily LLM budgets, queue backpressure, and cross-surface contact hygiene"; spec/marketingPolicy.md, "Story: Enforce agent subscription caps and the global STOP fence"
import { describe, expect, onTestFinished, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { dropDb, migratedDb, pgAvailable } from "../../../packages/platform/test/pg.ts";
import { createPaidAdapterRegistry } from "../src/adapters/paid.ts";
import { MarketingComplianceRuntime } from "../src/compliance-runtime.ts";
import { DEFAULT_DAILY_OUTREACH_CAP } from "../src/constants.ts";
import { NullNetworkCoreBridge, type ContactFenceInput } from "../src/network-bridge.ts";
import { canonicalContactHashes, keyedContactHash, platformPhoneHash } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore, PgMarketingStore, type MarketingStore } from "../src/store.ts";
import type { ContactFenceVerdict } from "../src/types.ts";
import { dispatchVipInvite, gateVipOutreach } from "../src/vip-engine.ts";

const VALID_VIP_INVITE_BODY =
  "Hi Maya,\n\nRead your distributed consensus paper and thought you would enjoy the conversation in New York City.\n\nHosting a quiet 6-seat off-the-record operator dinner next Thu in SoHo. Strictly no pitching and no investors.\n\n— Sloane\n\nReply STOP to opt out.";

function mustHash(
  kind: "email" | "handle" | "phone",
  value: string,
  env: Record<string, string | undefined>,
): string {
  const digest = keyedContactHash(kind, value, env);
  if (!digest) throw new Error(`Expected keyedContactHash for ${kind}:${value}`);
  return digest;
}

async function makeStore(
  prefix: string,
  clock: SimClock,
  hashKey: string,
): Promise<MarketingStore> {
  if (pgAvailable) {
    const dbUrl = await migratedDb(prefix);
    onTestFinished(() => dropDb(dbUrl));
    const pgStore = new PgMarketingStore(dbUrl, { clock, hashKey });
    onTestFinished(() => pgStore.close());
    return pgStore;
  }
  return new MemoryMarketingStore({ clock, hashKey });
}

describe("VIP outreach cross-surface contact safety, cooldowns, and recipient persistence", () => {
  test("blocks VIP sends across email-matched HumanPartners, canonical LinkedIn/social handles, runtime compliance suppressions, and linked bridge fences while preserving minor precedence", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    // 14:00 local NYC (19:00 UTC in Dec) — outside quiet hours
    const clock = new SimClock(Date.UTC(2026, 11, 10, 19, 0, 0));
    const hashKey = "vip-cross-surface-hash-key-0123456789abcdef";
    const token = "vip-cross-surface-op-token-0123456789abcdef";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      MARKETING_LIVE_SEND: "1",
      MARKETING_LIVE_BILLING: "1",
      RESEND_API_KEY: "re_vip_cross_surface_key",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
      MARKETING_UNSUBSCRIBE_SECRET: "vip-cross-surface-unsub-secret-012345",
    };

    const store = await makeStore("vip_cross_surface_safety_1", clock, hashKey);

    let resendCalls = 0;
    const paidAdapters = createPaidAdapterRegistry({
      env,
      clock,
      store,
      fetchFn: () => {
        resendCalls += 1;
        return Promise.resolve(
          new Response(JSON.stringify({ id: `re_vip_cs_${resendCalls}` }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      },
    });

    const compliance = new MarketingComplianceRuntime({ clock, env });
    const fencedHandles = new Set<string>(["fenced_founder"]);
    const fencedPlatformPhone = platformPhoneHash("+12125550177", hashKey);
    if (!fencedPlatformPhone) throw new Error("Expected platformPhoneHash");
    const fencedPhoneHashes = new Set<string>([fencedPlatformPhone]);

    class CustomFenceBridge extends NullNetworkCoreBridge {
      override checkContactFence(input: ContactFenceInput = {}): Promise<ContactFenceVerdict> {
        if (
          (input.handle && fencedHandles.has(input.handle.toLowerCase())) ||
          (input.phoneHash && fencedPhoneHashes.has(input.phoneHash))
        ) {
          return Promise.resolve({
            allowed: false,
            banned: false,
            globallyStopped: true,
            knownMinor: false,
            recycledHold: false,
            reason: "platform_handle_or_phone_stopped",
            source: "platform_pg",
          });
        }
        return super.checkContactFence(input);
      }
    }

    const bridge = new CustomFenceBridge();
    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token,
      paidAdapters,
      compliance,
      bridge,
      env,
    });
    onTestFinished(() => srv.stop());

    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    const campaign = await store.createCampaign({
      slug: "nyc-vip-cross-surface",
      name: "NYC VIP Cross Surface",
      city: "nyc",
      appId: "ntwrk",
      desireLane: "cofounder_venture",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    await store.upsertAgent({
      personaId: "operator",
      displayName: "Sloane",
      appId: "ntwrk",
      provider: "surplus",
      authMode: "api",
    });

    // 1. Cross-channel HumanPartner created via phone/X (handleOrEmailHmac != emailHash) with contactEmail & stopped/banned/minor
    const smsHuman = await store.upsertHuman({
      handleOrEmailHmac: mustHash("phone", "+12125550141", env),
      displayLabel: "Sms Stopped Founder",
      channel: "x",
      role: "applicant",
      city: "nyc",
      contactEmail: "sms-stopped@founder.test",
    });
    await store.markHumanStopped(smsHuman.id, "sms_stop");

    const crossChannelVip = await store.createVipProspect({
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "cofounder_venture",
      name: "Sms Stopped Founder",
      archetype: "startup_founder",
      publicSource: "sec_form_d",
      prestigeScore: 90,
      contactEmail: "sms-stopped@founder.test",
      inviteDraft: VALID_VIP_INVITE_BODY,
      status: "scored",
    });
    const resCrossChannel = await fetch(`${srv.url}/api/vips/${crossChannelVip.id}/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ mode: "send" }),
    });
    expect(resCrossChannel.status).toBe(403);
    expect((await store.getVipProspect(crossChannelVip.id))?.status).toBe("scored");

    // 2. LinkedIn country-subdomain + query-string URL matched against platform-prefixed linkedin:slug suppression
    const linkedinExpectedHash = mustHash("handle", "linkedin:elena-vance", env);
    const linkedinHashes = canonicalContactHashes("handle", "linkedin:elena-vance", env, "linkedin");
    expect(linkedinHashes).toContain(linkedinExpectedHash);
    await store.recordContactSuppression({
      contactHash: linkedinExpectedHash,
      reason: "linkedin_stop",
      sourceChannel: "linkedin",
    });
    const linkedinVip = await store.createVipProspect({
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "cofounder_venture",
      name: "Elena Vance",
      archetype: "startup_founder",
      publicSource: "apollo_verified",
      sourceUrl: "https://uk.linkedin.com/in/Elena-Vance/?trk=public_profile",
      prestigeScore: 88,
      contactEmail: "elena@vance.test",
      inviteDraft: VALID_VIP_INVITE_BODY,
      status: "scored",
    });
    const resLinkedin = await fetch(`${srv.url}/api/vips/${linkedinVip.id}/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ mode: "send" }),
    });
    expect(resLinkedin.status).toBe(403);

    // 3. Runtime compliance suppression (one-click RFC 8058 unsubscribe in compliance.suppression)
    compliance.suppression.suppress({
      kind: "email",
      value: "runtime-unsub@founder.test",
      scope: "global",
      reason: "rfc8058_unsubscribe",
      source: "unsubscribe_endpoint",
    });
    const runtimeUnsubVip = await store.createVipProspect({
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "cofounder_venture",
      name: "Runtime Unsub Founder",
      archetype: "startup_founder",
      publicSource: "sec_form_d",
      prestigeScore: 87,
      contactEmail: "runtime-unsub@founder.test",
      inviteDraft: VALID_VIP_INVITE_BODY,
      status: "scored",
    });
    const resRuntimeUnsub = await fetch(`${srv.url}/api/vips/${runtimeUnsubVip.id}/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ mode: "send" }),
    });
    expect(resRuntimeUnsub.status).toBe(403);

    // 4. Bridge handle fence + linked-human platformPhoneHash fence
    const bridgeHandleVip = await store.createVipProspect({
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "cofounder_venture",
      name: "Fenced Handle Founder",
      archetype: "startup_founder",
      publicSource: "yc",
      sourceUrl: "https://x.com/fenced_founder",
      prestigeScore: 89,
      contactEmail: "fenced@founder.test",
      inviteDraft: VALID_VIP_INVITE_BODY,
      status: "scored",
    });
    const resBridgeHandle = await fetch(`${srv.url}/api/vips/${bridgeHandleVip.id}/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ mode: "send" }),
    });
    expect(resBridgeHandle.status).toBe(403);

    const handleMatchedHuman = await store.upsertHuman({
      handleOrEmailHmac: mustHash("handle", "linked_phone_founder", env),
      displayLabel: "Linked Phone Founder",
      channel: "x",
      role: "vip",
      city: "nyc",
      phoneE164: "+12125550177",
    });
    expect(handleMatchedHuman.id).toBeTruthy();
    const linkedPhoneVip = await store.createVipProspect({
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "cofounder_venture",
      name: "Linked Phone Founder",
      archetype: "startup_founder",
      publicSource: "x:@linked_phone_founder",
      prestigeScore: 86,
      contactEmail: "linked-phone@founder.test",
      inviteDraft: VALID_VIP_INVITE_BODY,
      status: "scored",
    });
    const resLinkedPhone = await fetch(`${srv.url}/api/vips/${linkedPhoneVip.id}/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ mode: "send" }),
    });
    expect(resLinkedPhone.status).toBe(403);

    // 5. Minor suppression on secondary handle takes precedence over non-minor stop on email; rfc8058_unsubscribe classifies as contact_stopped
    await store.recordContactSuppression({
      contactHash: mustHash("email", "alias-minor@lab.test", env),
      reason: "rfc8058_unsubscribe",
      sourceChannel: "email",
      isMinor: false,
    });
    await store.recordContactSuppression({
      contactHash: mustHash("handle", "alias_minor_gh", env),
      reason: "minor_age_detected",
      sourceChannel: "github",
      isMinor: true,
    });
    const aliasMinorProspect = await store.createVipProspect({
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "cofounder_venture",
      name: "Alias Minor",
      archetype: "oss_maintainer",
      publicSource: "github:alias_minor_gh",
      prestigeScore: 85,
      contactEmail: "alias-minor@lab.test",
      inviteDraft: VALID_VIP_INVITE_BODY,
      status: "scored",
    });
    const minorGate = await gateVipOutreach({
      prospect: aliasMinorProspect,
      store,
      clock,
      env,
    });
    expect(minorGate.allowed).toBe(false);
    expect(minorGate.reason).toBe("contact_known_minor");

    await store.recordContactSuppression({
      contactHash: mustHash("email", "rfc-only@founder.test", env),
      reason: "rfc8058_unsubscribe",
      sourceChannel: "email",
      isMinor: false,
    });
    const rfcOnlyProspect = await store.createVipProspect({
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "cofounder_venture",
      name: "Rfc Unsub",
      archetype: "startup_founder",
      publicSource: "sec_form_d",
      prestigeScore: 85,
      contactEmail: "rfc-only@founder.test",
      inviteDraft: VALID_VIP_INVITE_BODY,
      status: "scored",
    });
    const rfcGate = await gateVipOutreach({
      prospect: rfcOnlyProspect,
      store,
      clock,
      env,
    });
    expect(rfcGate.allowed).toBe(false);
    expect(rfcGate.reason).toBe("contact_stopped");

    expect(resendCalls).toBe(0);
  });

  test("enforces 14-day cross-surface cold cooldown across source handles and daily outreach cap before provider dispatch", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 10, 19, 0, 0));
    const hashKey = "vip-cooldown-cap-hash-key-0123456789abcdef";
    const token = "vip-cooldown-cap-op-token-0123456789abcdef";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      MARKETING_LIVE_SEND: "1",
      MARKETING_LIVE_BILLING: "1",
      RESEND_API_KEY: "re_vip_cooldown_key",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
      MARKETING_UNSUBSCRIBE_SECRET: "vip-cooldown-unsub-secret-0123456789",
    };

    const store = await makeStore("vip_cross_surface_safety_2", clock, hashKey);

    let resendCalls = 0;
    const paidAdapters = createPaidAdapterRegistry({
      env,
      clock,
      store,
      fetchFn: () => {
        resendCalls += 1;
        return Promise.resolve(
          new Response(JSON.stringify({ id: `re_vip_cd_${resendCalls}` }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      },
    });

    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token,
      paidAdapters,
      env,
    });
    onTestFinished(() => srv.stop());

    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    const campaign = await store.createCampaign({
      slug: "nyc-vip-cooldown",
      name: "NYC VIP Cooldown",
      city: "nyc",
      appId: "ntwrk",
      desireLane: "cofounder_venture",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    const agent = await store.upsertAgent({
      personaId: "operator",
      displayName: "Sloane",
      appId: "ntwrk",
      provider: "surplus",
      authMode: "api",
    });

    // Cold social DM sent 3 days ago on @cooldown_founder -> blocks cold VIP email within 14-day window
    await store.recordContactTouchpoint({
      contactHash: mustHash("handle", "cooldown_founder", env),
      campaignId: campaign.id,
      surface: "platform",
      isCold: true,
      answered: false,
    });
    clock.advance(3 * 86_400_000);

    const cooldownVip = await store.createVipProspect({
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "cofounder_venture",
      name: "Cooldown Founder",
      archetype: "startup_founder",
      publicSource: "yc",
      sourceUrl: "https://x.com/cooldown_founder",
      prestigeScore: 90,
      contactEmail: "cooldown@founder.test",
      inviteDraft: VALID_VIP_INVITE_BODY,
      status: "scored",
    });

    const cooldownRes = await fetch(`${srv.url}/api/vips/${cooldownVip.id}/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ mode: "send" }),
    });
    expect(cooldownRes.status).toBe(403);
    const cooldownJson = (await cooldownRes.json()) as { reason?: string };
    expect(cooldownJson.reason).toBe("cold_cooldown_window_active");
    expect(resendCalls).toBe(0);

    // Daily outreach cap (canSendOutreach) exhausted today via operational outreach -> must NOT fire live email transport
    const cappedEmail = "daily-capped@founder.test";
    const cappedHuman = await store.upsertHuman({
      handleOrEmailHmac: mustHash("email", cappedEmail, env),
      displayLabel: "Daily Capped Founder",
      channel: "email",
      role: "vip",
      city: "nyc",
      contactEmail: cappedEmail,
    });
    for (let i = 0; i < DEFAULT_DAILY_OUTREACH_CAP; i += 1) {
      const msg = await store.createOutreachMessage({
        campaignId: campaign.id,
        agentId: agent.id,
        humanId: cappedHuman.id,
        channel: "email",
        tier: 1,
        subject: `Operational note ${i + 1}`,
        bodySummary: "Confirmed seat logistics.",
        leakCheckPass: true,
        desiredStatus: "queued",
      });
      await store.updateOutreachStatus(msg.id, "sent", `op-${i + 1}`);
    }

    const cappedVip = await store.createVipProspect({
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "cofounder_venture",
      name: "Daily Capped Founder",
      archetype: "startup_founder",
      publicSource: "sec_form_d",
      prestigeScore: 91,
      contactEmail: cappedEmail,
      inviteDraft: VALID_VIP_INVITE_BODY,
      status: "scored",
    });

    let transportInvoked = 0;
    const capDispatch = await dispatchVipInvite({
      prospect: cappedVip,
      store,
      agentId: agent.id,
      subject: "SoHo 6-seat dinner next Thu",
      body: VALID_VIP_INVITE_BODY,
      clock,
      env,
      paidAdapters: {
        execute() {
          transportInvoked += 1;
          return Promise.resolve({ ok: true, mode: "live", externalRef: "should_not_send" });
        },
      },
    });
    expect(capDispatch.ok).toBe(false);
    expect(capDispatch.blockedStatus).toBe("blocked_policy");
    expect(transportInvoked).toBe(0);
    expect((await store.getVipProspect(cappedVip.id))?.status).toBe("scored");
  });

  test("persists recipientEmail on live VIP send and resolves lastSentAtIso across email-matched and handle-matched humans for follow-up cooldown", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 1, 19, 0, 0));
    const hashKey = "vip-persist-followup-hash-key-0123456789ab";
    const token = "vip-persist-followup-op-token-0123456789ab";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      MARKETING_LIVE_SEND: "1",
      MARKETING_LIVE_BILLING: "1",
      RESEND_API_KEY: "re_vip_persist_key",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
      MARKETING_UNSUBSCRIBE_SECRET: "vip-persist-unsub-secret-0123456789ab",
    };

    const store = await makeStore("vip_cross_surface_safety_3", clock, hashKey);

    let resendCalls = 0;
    const paidAdapters = createPaidAdapterRegistry({
      env,
      clock,
      store,
      fetchFn: () => {
        resendCalls += 1;
        return Promise.resolve(
          new Response(JSON.stringify({ id: `re_vip_pf_${resendCalls}` }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      },
    });

    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token,
      paidAdapters,
      env,
    });
    onTestFinished(() => srv.stop());

    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    const campaign = await store.createCampaign({
      slug: "nyc-vip-persist",
      name: "NYC VIP Persist",
      city: "nyc",
      appId: "ntwrk",
      desireLane: "cofounder_venture",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    const agent = await store.upsertAgent({
      personaId: "operator",
      displayName: "Sloane",
      appId: "ntwrk",
      provider: "surplus",
      authMode: "api",
    });

    // Prospect created on Day 0 WITHOUT contactEmail; sent live on Day 20 supplying recipientEmail
    const unenrichedVip = await store.createVipProspect({
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "cofounder_venture",
      name: "Maya Lin",
      archetype: "startup_founder",
      publicSource: "sec_form_d",
      prestigeScore: 92,
      contactEmail: null,
      inviteDraft: VALID_VIP_INVITE_BODY,
      status: "drafted",
    });
    const socialHuman = await store.upsertHuman({
      handleOrEmailHmac: mustHash("handle", "kenji_chef", env),
      displayLabel: "Chef Kenji",
      channel: "x",
      role: "vip",
      city: "nyc",
      contactEmail: "kenji@atelier.test",
    });
    const crossHumanVip = await store.createVipProspect({
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "bespoke_irl_experience",
      name: "Kenji Sato",
      archetype: "michelin_chef_hospitality",
      publicSource: "michelin",
      prestigeScore: 90,
      contactEmail: "kenji@atelier.test",
      inviteDraft: VALID_VIP_INVITE_BODY,
      status: "invited",
    });

    clock.advance(20 * 86_400_000);

    const liveSendRes = await fetch(`${srv.url}/api/vips/${unenrichedVip.id}/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        mode: "send",
        recipientEmail: "maya.lin@helios.test",
        subject: "SoHo 6-seat dinner next Thu",
      }),
    });
    expect(liveSendRes.status).toBe(200);
    expect(resendCalls).toBe(1);

    const persistedAfterSend = await store.getVipProspect(unenrichedVip.id);
    expect(persistedAfterSend?.status).toBe("invited");
    expect(persistedAfterSend?.contactEmail).toBe("maya.lin@helios.test");

    const recentOutreach = await store.createOutreachMessage({
      campaignId: campaign.id,
      agentId: agent.id,
      humanId: socialHuman.id,
      channel: "email",
      tier: 1,
      subject: "Monday dinner in SoHo",
      bodySummary: VALID_VIP_INVITE_BODY,
      leakCheckPass: true,
      desiredStatus: "queued",
    });
    await store.updateOutreachStatus(recentOutreach.id, "sent", "re_kenji_1");

    // 2 days after Touch #1 (Day 22; createdAt is 22d old, but actual send was 2d ago!): follow-ups MUST be blocked
    clock.advance(2 * 86_400_000);
    const earlyFollowUpRes = await fetch(`${srv.url}/api/vips/${unenrichedVip.id}/follow-up`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ senderName: "Sloane", send: false }),
    });
    expect(earlyFollowUpRes.status).toBe(400);

    const crossFollowUpRes = await fetch(`${srv.url}/api/vips/${crossHumanVip.id}/follow-up`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ senderName: "Sloane", send: false }),
    });
    expect(crossFollowUpRes.status).toBe(400);
  });
});
