import {
  ALL_SEED_VENUES,
  computeProspectHmacHash,
  DAY,
  evaluateOpportunityRoute,
  HOUR,
  LeakGuard,
  MINUTE,
  scoreExternalProspect,
  type AppId,
  type City,
  type MemberId,
  type Proposal,
} from "@thenetwork/core";
import { clefRelayClassifierFromEnv } from "../../engine/src/relayClef.ts";
import { calendarSchedulingBridgeFromEnv } from "../../network/service/calendar-scheduling.ts";
import { WORK_EMAIL_WEBHOOK_PATH } from "../../network/service/service.ts";
import { PHOTO_CONSENT } from "../../platform/src/photos.ts";
import { YelpMcpVenueProvider } from "../../platform/src/venue-provider.ts";
import {
  ALL_TWENTY_NETWORKS,
  makeSyntheticPng,
  simPhone,
  type FullAppLifecycleSummary,
  type FullAppSimStack,
} from "./fullAppSim.ts";

export interface RunFullAppLifecycleOptions {
  readonly days?: number;
  readonly seed?: number;
}

function makeProposal(input: {
  id: string;
  kind: Proposal["kind"];
  participants: readonly MemberId[];
  objective: string;
  category: Proposal["category"];
  city: City;
  nowMs: number;
  generator?: string;
}): Proposal {
  return {
    id: input.id,
    kind: input.kind,
    participants: [...input.participants],
    alternates: [],
    objective: input.objective,
    category: input.category,
    city: input.city,
    window: { start: input.nowMs, end: input.nowMs + 7 * DAY },
    score: 0.88,
    components: {
      fit: 0.9,
      mutualBenefit: 0.88,
      warmPath: 0.2,
      novelty: 0.85,
      timingFit: 0.9,
      activationCost: 0.05,
      interruptionCost: 0.05,
      load: 0,
      repetition: 0,
      socialRisk: 0,
      confidence: 0.9,
    },
    exploration: false,
    explanations: Object.fromEntries(input.participants.map(p => [p, input.objective])),
    generator: input.generator ?? "full_app_sim",
    createdAt: input.nowMs,
  };
}

export async function runFullAppLifecycle(
  stack: FullAppSimStack,
  opts: RunFullAppLifecycleOptions = {},
): Promise<FullAppLifecycleSummary> {
  const startMs = stack.clock.now();
  const days = Math.max(7, opts.days ?? 21);
  const seed = opts.seed ?? 1;
  let phoneIndex = 0;
  const nextPhone = () => simPhone(++phoneIndex);

  await stack.advance(0);

  const [publicEventCountRow] = await stack.sql<{ n: number }[]>`
    select count(*)::int as n from network.public_events
  `;
  const publicEventsImported = Number(publicEventCountRow?.n ?? 0);

  const bridgePing = await stack.marketingBridge.ping();

  const discRes = await fetch(`${stack.marketing.url}/api/discovery`, {
    method: "POST",
    headers: stack.marketingHeaders,
    body: JSON.stringify({
      city: "nyc",
      limitPerSource: 3,
      autoPersist: true,
      campaignId: stack.marketingCampaignId,
    }),
  });
  const discBody = (await discRes.json()) as { leads?: unknown[] };
  const marketingLeadsDiscovered = Array.isArray(discBody.leads) ? discBody.leads.length : 0;

  await fetch(`${stack.marketing.url}/api/ads/campaigns`, {
    method: "POST",
    headers: stack.marketingHeaders,
    body: JSON.stringify({
      platform: "meta",
      appId: "ntwrk",
      city: "nyc",
      name: "Full-App Sim NYC Meta Campaign",
      dailyBudgetCents: 3500,
      destinationUrl: "https://ntwrk.party/nyc",
      campaignId: stack.marketingCampaignId,
    }),
  });

  const accessJwt = await stack.fleet.cfAccess.mintJwt({
    email: "ops@thenetwork.test",
  });
  const accessCheck = await stack.accessVerifier.verify(accessJwt);
  if (!accessCheck) throw new Error("CF Access verification failed against cfAccess twin");

  const tileUrl = stack.fleet.webhooksSink.tileUrlTemplate
    .replace("{z}", "12")
    .replace("{x}", "1205")
    .replace("{y}", "1539");
  await fetch(tileUrl);
  await fetch(stack.fleet.webhooksSink.telemetrySinkUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ event: "sim_boot", app: "ntwrk", at: stack.clock.now() }),
  });

  await stack.site("love", "/join");
  await fetch(`${stack.fleet.turnstile.scriptUrl}?render=explicit`);

  const nadiaPhone = nextPhone();
  const nadiaJoin = await stack.joinViaWeb({
    app: "love",
    phone: nadiaPhone,
    firstName: "Nadia",
    age: 28,
    homeCity: "nyc",
    neighborhood: "Williamsburg",
    interests: ["coffee", "books", "running"],
    attribution: {
      utmSource: "sim-meta",
      utmMedium: "paid",
      utmCampaign: "nyc-launch",
      entrySurface: "web",
    },
  });
  if (!nadiaJoin.ok || !nadiaJoin.memberId) throw new Error(`Nadia join failed: ${JSON.stringify(nadiaJoin.body)}`);
  await stack.verifyMember("love", nadiaJoin.memberId);

  const marcusPhone = nextPhone();
  const marcusJoin = await stack.joinViaWeb({
    app: "career",
    phone: marcusPhone,
    firstName: "Marcus",
    age: 31,
    homeCity: "nyc",
    neighborhood: "SoHo",
    interests: ["engineering", "systems", "typescript"],
    attribution: {
      utmSource: "sim-hn",
      utmMedium: "organic",
      utmCampaign: "career-nyc",
      entrySurface: "web",
    },
  });
  if (!marcusJoin.ok || !marcusJoin.memberId) throw new Error(`Marcus join failed: ${JSON.stringify(marcusJoin.body)}`);
  await stack.verifyMember("career", marcusJoin.memberId);

  const chloePhone = nextPhone();
  const chloeJoin = await stack.joinViaWeb({
    app: "friendship",
    phone: chloePhone,
    firstName: "Chloe",
    age: 27,
    homeCity: "sf",
    neighborhood: "Mission",
    interests: ["pottery", "coffee", "hiking"],
    attribution: {
      utmSource: "sim-qr",
      utmMedium: "poster",
      utmCampaign: "sf-friendship",
      entrySurface: "web",
    },
  });
  if (!chloeJoin.ok || !chloeJoin.memberId) throw new Error(`Chloe join failed: ${JSON.stringify(chloeJoin.body)}`);
  await stack.verifyMember("friendship", chloeJoin.memberId);

  const owenPhone = nextPhone();
  const owenJoin = await stack.joinViaWeb({
    app: "ntwrk",
    phone: owenPhone,
    firstName: "Owen",
    age: 30,
    homeCity: "chicago",
    neighborhood: "West Loop",
    interests: ["coffee", "music"],
    attribution: {
      utmSource: "sim-referral",
      utmMedium: "web",
      utmCampaign: "chicago-launch",
      entrySurface: "web",
    },
  });
  if (!owenJoin.ok || !owenJoin.memberId) throw new Error(`Owen join failed: ${JSON.stringify(owenJoin.body)}`);
  await stack.verifyMember("ntwrk", owenJoin.memberId);

  const leoTeenPhone = nextPhone();
  const leoTeenJoin = await stack.joinViaWeb({
    app: "friendship",
    phone: leoTeenPhone,
    firstName: "Leo",
    birthdate: "2011-05-15",
    homeCity: "nyc",
    neighborhood: "Park Slope",
    interests: ["chess", "board games", "parks"],
  });
  if (!leoTeenJoin.ok || !leoTeenJoin.memberId) throw new Error(`Leo teen join failed: ${JSON.stringify(leoTeenJoin.body)}`);

  const kidPhone = nextPhone();
  const kidJoin = await stack.joinViaWeb({
    app: "friendship",
    phone: kidPhone,
    firstName: "Sammy",
    birthdate: "2015-05-15",
    homeCity: "nyc",
    neighborhood: "Park Slope",
  });
  const under13Declined = !kidJoin.ok && kidJoin.status === 400 && kidJoin.body.error === "under_age";

  const photoRes = await stack.site("love", "/api/photos", {
    browser: nadiaJoin.browser,
    method: "POST",
    headers: { "content-type": "image/png", "x-photo-consent": PHOTO_CONSENT.version },
    body: Buffer.from(makeSyntheticPng("nadia-love")),
  });
  if (photoRes.status !== 200) throw new Error(`Love photo upload failed: ${photoRes.status}`);
  const photoBody = (await photoRes.json()) as { id: string };

  if (stack.svc.venueProvider) {
    const venueSearch = await stack.svc.venueProvider.findAndRankVenues(
      {
        city: "nyc",
        memberAreas: ["West Village"],
        members: [],
        startMs: stack.clock.now() + 24 * HOUR,
        mode: "solo",
        app: "friendship",
      },
      stack.clock.now(),
      { allowExternalSearch: true },
    );
    const yelpCandidate = venueSearch.candidates.find(c => c.venue.yelpId);
    const yelpMcp = new YelpMcpVenueProvider({ env: stack.env, clock: stack.clock });
    if (yelpCandidate) {
      await yelpMcp.getVenueTiebreakSignals(yelpCandidate.venue);
    } else {
      const seedYelp = (await stack.svc.meetup.listVenues("nyc")).find(v => v.yelpId);
      if (seedYelp) await yelpMcp.getVenueTiebreakSignals(seedYelp);
    }
  }

  await stack.advance(25 * HOUR);

  const chloeTurn = await stack.sendSignedTurn({
    from: chloePhone,
    app: "friendship",
    text: "Anything fun happening this weekend?",
  });
  const chloeReplay = await stack.sendSignedTurn({
    from: chloePhone,
    app: "friendship",
    text: "Anything fun happening this weekend?",
    messageId: chloeTurn.messageId,
  });
  if (chloeReplay.status !== 200) {
    throw new Error(`Signed turn replay failed: ${chloeReplay.status}`);
  }

  await stack.sendSignedTurn({
    from: nadiaPhone,
    app: "love",
    text: "Show me events this weekend",
  });
  await stack.sendSignedTurn({
    from: marcusPhone,
    app: "career",
    text: "Show me events this week",
  });
  await stack.sendSignedTurn({
    from: leoTeenPhone,
    app: "friendship",
    text: "Anything fun happening this weekend?",
  });

  const loveExt = await stack.svc.fallback.fetchRecommendations(stack.sql, {
    appId: "love",
    memberId: nadiaJoin.memberId as MemberId,
    memberAge: 28,
    city: "nyc",
    domain: "love",
    kind: "ExtLoveSingles",
    candidateTags: ["coffee", "books"],
    inNetworkCount: 0,
    hoursWaited: 26,
    memberRequested: true,
    limit: 3,
  });
  const [loveShownRow] = await stack.sql<{ n: number }[]>`
    select count(*)::int as n from network.external_rec_feedback
    where app_id = 'love' and domain = 'love'
  `;
  const loveExternalRecsCount = Math.max(loveExt.recs.length, Number(loveShownRow?.n ?? 0));

  const careerExt = await stack.svc.fallback.fetchRecommendations(stack.sql, {
    appId: "career",
    memberId: marcusJoin.memberId as MemberId,
    memberAge: 31,
    city: "nyc",
    domain: "career",
    kind: "ExtJobOrGig",
    candidateTags: ["engineering", "systems", "handyman"],
    inNetworkCount: 0,
    hoursWaited: 26,
    memberRequested: true,
    limit: 5,
  });
  const [careerShownRow] = await stack.sql<{ n: number }[]>`
    select count(*)::int as n from network.external_rec_feedback
    where app_id = 'career' and domain = 'career'
  `;
  const careerExternalRecsCount = Math.max(careerExt.recs.length, Number(careerShownRow?.n ?? 0));

  const friendshipExt = await stack.svc.fallback.fetchRecommendations(stack.sql, {
    appId: "friendship",
    memberId: chloeJoin.memberId as MemberId,
    memberAge: 27,
    city: "sf",
    domain: "friendship",
    kind: "ExtPublicEvent",
    candidateTags: ["pottery", "coffee"],
    inNetworkCount: 0,
    hoursWaited: 26,
    memberRequested: true,
    limit: 4,
  });
  const [friendshipShownRow] = await stack.sql<{ n: number }[]>`
    select count(*)::int as n from network.external_rec_feedback
    where app_id = 'friendship' and domain = 'friendship'
  `;
  const friendshipExternalRecsCount = Math.max(friendshipExt.recs.length, Number(friendshipShownRow?.n ?? 0));

  const teenExt = await stack.svc.fallback.fetchRecommendations(stack.sql, {
    appId: "friendship",
    memberId: leoTeenJoin.memberId as MemberId,
    memberAge: 15,
    city: "nyc",
    domain: "friendship",
    kind: "ExtPublicMunicipalEvent",
    candidateTags: ["parks", "chess"],
    inNetworkCount: 0,
    hoursWaited: 26,
    memberRequested: true,
    limit: 4,
  });
  const teenFeedbackRows = await stack.sql<{ provider: string; domain: string }[]>`
    select provider, domain from network.external_rec_feedback
    where app_id = 'friendship' and member_id = ${leoTeenJoin.memberId}
  `;
  const teenExternalRecsAllAgesOnly =
    (teenExt.recs.length > 0 || teenFeedbackRows.length > 0) &&
    teenExt.recs.every(r => r.vettedAllAges === true && r.kind === "ExtPublicMunicipalEvent" && r.domain === "friendship") &&
    teenFeedbackRows.every(r => r.provider === "municipal_opendata" && r.domain === "friendship");

  let attributionEventsCount = 0;
  for (let attempt = 0; attempt < 20; attempt++) {
    const attrRes = await fetch(`${stack.marketing.url}/api/attribution`, {
      headers: stack.marketingHeaders,
    });
    const attrBody = (await attrRes.json()) as { events?: Array<{ eventKind: string }> };
    attributionEventsCount = (attrBody.events ?? []).filter(e => e.eventKind === "signup_verified_adult").length;
    if (attributionEventsCount >= 4) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }

  const mayaPhone = nextPhone();
  const mayaJoin = await stack.joinViaWeb({
    app: "friendship",
    phone: mayaPhone,
    firstName: "Maya",
    age: 29,
    homeCity: "nyc",
    neighborhood: "East Village",
    interests: ["coffee", "books"],
  });
  if (!mayaJoin.ok || !mayaJoin.memberId) throw new Error("Maya join failed");
  await stack.verifyMember("friendship", mayaJoin.memberId);

  const samFriendshipPhone = nextPhone();
  const samFriendshipJoin = await stack.joinViaWeb({
    app: "friendship",
    phone: samFriendshipPhone,
    firstName: "Sam",
    age: 30,
    homeCity: "nyc",
    neighborhood: "East Village",
    interests: ["coffee", "board games"],
  });
  if (!samFriendshipJoin.ok || !samFriendshipJoin.memberId) throw new Error("Sam join failed");
  await stack.verifyMember("friendship", samFriendshipJoin.memberId);

  const nycGroupVenue = ALL_SEED_VENUES.find(v => v.city === "nyc" && v.walkInGroupCapacity >= 6)!;
  const sfGroupVenue = ALL_SEED_VENUES.find(v => v.city === "sf" && v.walkInGroupCapacity >= 6)!;

  const lumaStart = stack.clock.now() + 72 * HOUR;
  await stack.svc.meetup.upsertExternalEvent({
    id: "sim-ext-luma-nyc-1",
    city: "nyc",
    appId: "friendship",
    source: "host_native",
    platform: "luma",
    title: "East Village Coffee & Books Circle",
    description: "Small-group neighborhood coffee conversation.",
    interest: "coffee",
    venueId: nycGroupVenue.id,
    startAt: lumaStart,
    endAt: lumaStart + 2 * HOUR,
    anchorMemberId: mayaJoin.memberId,
    confirmedNetworkAnchors: 1,
    confirmedNetworkTotal: 2,
    approvedExternalCap: 4,
    externalCrowdDisclosed: true,
    reviewApproved: false,
    status: "draft",
  });

  const lumaPubRes = await stack.staff("/apps/friendship/external-events/sim-ext-luma-nyc-1/review", {
    approved: true,
    publish: true,
  }, { staffId: "ops@thenetwork.test" });
  if (lumaPubRes.status !== 200) throw new Error(`Luma event publish failed: ${lumaPubRes.status} ${await lumaPubRes.text()}`);
  const lumaPubBody = (await lumaPubRes.json()) as { event?: { externalEventId?: string } };
  const lumaEventExternalId = lumaPubBody.event?.externalEventId ?? "";
  if (!lumaEventExternalId) throw new Error(`Luma publish did not stamp externalEventId: ${JSON.stringify(lumaPubBody)}`);

  const lumaGuestPhone = nextPhone();
  const lumaGuestId = "gst-sim-luma-01";
  stack.fleet.luma.registerGuest({
    id: lumaGuestId,
    event_id: lumaEventExternalId,
    user_first_name: "Elena",
    user_name: "Elena Guest",
    phone_number: lumaGuestPhone,
    approval_status: "pending_approval",
    registration_answers: [
      { question_id: "adult_18_plus", question_type: "text", label: "Are you 18 or older?", value: "Yes" },
      { question_id: "interest_detail", question_type: "text", label: "What brings you here?", value: "Neighborhood coffee and books" },
    ],
  });

  const lumaHookRes = await stack.sendLumaWebhook({
    type: "guest.registered",
    data: {
      event_api_id: lumaEventExternalId,
      api_id: lumaGuestId,
      user_first_name: "Elena",
      user_name: "Elena Guest",
      approval_status: "pending_approval",
      registration_answers: [
        { question_id: "adult_18_plus", label: "Are you 18 or older?", value: "Yes" },
        { question_id: "interest_detail", label: "What brings you here?", value: "Neighborhood coffee and books" },
      ],
    },
  });
  if (lumaHookRes.status !== 200) throw new Error(`Luma webhook failed: ${lumaHookRes.status} ${await lumaHookRes.text()}`);

  const rsvpPrepare = await stack.staff(
    `/apps/friendship/external-events/sim-ext-luma-nyc-1/rsvps?city=nyc`,
    { action: "prepare", guestId: lumaGuestId, verifiedPhone: lumaGuestPhone },
    { staffId: "ops@thenetwork.test" },
  );
  if (rsvpPrepare.status !== 200) {
    throw new Error(`Luma RSVP prepare failed: ${rsvpPrepare.status} ${await rsvpPrepare.text()}`);
  }
  const rsvpReconcile = await stack.staff(
    `/apps/friendship/external-events/sim-ext-luma-nyc-1/rsvps?city=nyc`,
    { action: "reconcile", guestId: lumaGuestId },
    { staffId: "ops@thenetwork.test" },
  );
  if (rsvpReconcile.status !== 200) {
    throw new Error(`Luma RSVP reconcile failed: ${rsvpReconcile.status} ${await rsvpReconcile.text()}`);
  }

  const lumaGuestJoin = await stack.joinViaWeb({
    app: "friendship",
    phone: lumaGuestPhone,
    firstName: "Elena",
    age: 28,
    homeCity: "nyc",
    neighborhood: "East Village",
    interests: ["coffee", "books"],
  });
  if (!lumaGuestJoin.ok || !lumaGuestJoin.memberId) throw new Error("Luma guest join failed");
  await stack.verifyMember("friendship", lumaGuestJoin.memberId);

  const [lumaRsvpAfterJoin] = await stack.sql<{ network_vouched: boolean }[]>`
    select network_vouched from platform.external_event_rsvps
    where event_id = 'sim-ext-luma-nyc-1' and guest_external_id = ${lumaGuestId}
  `;
  const lumaGuestConvertedMemberId = lumaRsvpAfterJoin?.network_vouched === true ? lumaGuestJoin.memberId : null;

  const meetupStart = stack.clock.now() + 96 * HOUR;
  await stack.svc.meetup.upsertExternalEvent({
    id: "sim-ext-meetup-sf-1",
    city: "sf",
    appId: "friendship",
    source: "host_native",
    platform: "meetup",
    title: "Mission Saturday Coffee Walk",
    description: "Casual neighborhood walk and espresso.",
    interest: "coffee",
    venueId: sfGroupVenue.id,
    startAt: meetupStart,
    endAt: meetupStart + 2 * HOUR,
    anchorMemberId: chloeJoin.memberId,
    confirmedNetworkAnchors: 1,
    confirmedNetworkTotal: 2,
    approvedExternalCap: 4,
    externalCrowdDisclosed: true,
    reviewApproved: false,
    status: "draft",
  });

  const meetupPubRes = await stack.staff(
    "/apps/friendship/external-events/sim-ext-meetup-sf-1/review?city=sf",
    { approved: true, publish: true },
    { staffId: "ops@thenetwork.test" },
  );
  if (meetupPubRes.status !== 200) {
    throw new Error(`Meetup event publish failed: ${meetupPubRes.status} ${await meetupPubRes.text()}`);
  }
  const meetupPubBody = (await meetupPubRes.json()) as { event?: { externalEventId?: string } };
  const meetupEventExternalId = meetupPubBody.event?.externalEventId ?? "";

  await stack.advance(2 * HOUR);

  const personas = await stack.svc.meetup.listMatchmakerPersonas("nyc", "love");
  const activePersona = personas.find(p => p.status === "active") ?? personas[0];
  if (!activePersona) throw new Error("No seeded matchmaker persona found for nyc/love");

  const prospectPhone = nextPhone();
  const prospectPhoneHash = stack.svc.accounts.phoneHash(prospectPhone);
  const prospectDedupeHash = await computeProspectHmacHash(stack.env.PLATFORM_HASH_KEY ?? "full-app-sim-platform-hash-key-32bytes", prospectPhone);

  const scoredProspect = scoreExternalProspect(
    {
      app: "love",
      age: 28,
      city: "nyc",
      neighborhood: "Williamsburg",
      tags: ["coffee", "books", "running"],
      maxTravelMinutes: 45,
    },
    {
      id: "sim-prospect-nyc-1",
      city: "nyc",
      sourcePlatform: "luma",
      assignedPersonaId: activePersona.id,
      assignedPersonaGender: activePersona.gender,
      dedupeHash: prospectDedupeHash,
      phoneHash: prospectPhoneHash,
      firstName: "Devon",
      statedAge: 29,
      gender: "unknown",
      seeks: [],
      neighborhood: "Williamsburg",
      facets: { "interest:coffee": true, "interest:books": true, "interest:running": true },
      consentState: "none",
      createdAtMs: stack.clock.now() - 12 * HOUR,
      lastContactAtMs: stack.clock.now() - 12 * HOUR,
      expiresAtMs: stack.clock.now() + 20 * DAY,
      recontactCount: 0,
      inviteAttempts: 0,
      held: false,
      redFlagged: false,
    },
    stack.clock.now(),
  );
  if (!scoredProspect.admissible || scoredProspect.score < 500) {
    throw new Error(`External prospect failed quality gate: ${JSON.stringify(scoredProspect)}`);
  }

  await stack.svc.meetup.upsertExternalProspect("love", {
    id: "sim-prospect-nyc-1",
    city: "nyc",
    sourcePlatform: "luma",
    assignedPersonaId: activePersona.id,
    dedupeHash: prospectDedupeHash,
    phoneHash: prospectPhoneHash,
    firstName: "Devon",
    statedAge: 29,
    neighborhood: "Williamsburg",
    facets: { "interest:coffee": true, "interest:books": true, "interest:running": true },
    consentState: "intro_single_only",
    recontactCount: 0,
    expiresAt: stack.clock.now() + 20 * DAY,
    nowMs: stack.clock.now(),
  });

  for (const state of ["member_sparse", "brief_review", "scouting", "prospect_qualifying"] as const) {
    const res = await stack.svc.meetup.upsertSourcingTicket("love", {
      id: "sim-ticket-nyc-1",
      appId: "love",
      city: "nyc",
      memberId: nadiaJoin.memberId,
      prospectId: "sim-prospect-nyc-1",
      prospectDedupeHash,
      assignedPersonaId: activePersona.id,
      state,
      nowMs: stack.clock.now(),
    });
    if (!res.ok) throw new Error(`Sourcing ticket transition to ${state} failed: ${res.reason}`);
  }

  const prospectJoin = await stack.joinViaWeb({
    app: "love",
    phone: prospectPhone,
    firstName: "Devon",
    age: 29,
    homeCity: "nyc",
    neighborhood: "Williamsburg",
    interests: ["coffee", "books", "running"],
  });
  if (!prospectJoin.ok || !prospectJoin.memberId) throw new Error("Prospect join failed");
  await stack.verifyMember("love", prospectJoin.memberId);

  const [prospectRow] = await stack.sql<{ converted_member_id: string | null }[]>`
    select converted_member_id from platform.external_prospects where id = 'sim-prospect-nyc-1'
  `;
  const [ticketRow] = await stack.sql<{ state: string; closed_reason: string | null }[]>`
    select state, closed_reason from platform.external_sourcing_tickets where id = 'sim-ticket-nyc-1'
  `;
  const sourcingTicketsClosed = ticketRow?.state === "closed" && ticketRow?.closed_reason === "converted" ? 1 : 0;

  const careerMgrPhone = nextPhone();
  const careerMgrJoin = await stack.joinViaWeb({
    app: "career",
    phone: careerMgrPhone,
    firstName: "Priya",
    age: 35,
    homeCity: "nyc",
    neighborhood: "Midtown",
    interests: ["hiring", "engineering", "distributed systems"],
  });
  if (!careerMgrJoin.ok || !careerMgrJoin.memberId) throw new Error("Career manager join failed");
  await stack.verifyMember("career", careerMgrJoin.memberId);

  const careerRt = stack.svc.runtimeFor("career", "nyc")!;
  await careerRt.scoped(async tx => {
    await tx`
      insert into network.channel_identities (app_id, member_id, channel, address, is_primary)
      values
        ('career', ${marcusJoin.memberId}, 'email', 'marcus@career-sim.example', true),
        ('career', ${careerMgrJoin.memberId}, 'email', 'priya@career-sim.example', true)
      on conflict do nothing
    `;
  });
  await careerRt.identities();
  await careerRt.unitOfWork(async n => {
    const net = n as unknown as {
      members: Map<string, { stage: string; verified?: boolean }>;
      fromProposal(p: Proposal, origin: string, now: number): void;
      reveal(o: ReturnType<typeof n.opps.get>): void | Promise<void>;
    };
    for (const id of [marcusJoin.memberId!, careerMgrJoin.memberId!]) {
      const m = net.members.get(id);
      if (m) {
        m.stage = "active";
        m.verified = true;
      }
    }
    const proposal = makeProposal({
      id: "sim-opp-career-warm-email",
      kind: "intro",
      participants: [marcusJoin.memberId as MemberId, careerMgrJoin.memberId as MemberId],
      objective: "Staff backend engineer warm intro",
      category: "professional",
      city: "nyc",
      nowMs: stack.clock.now(),
    });
    net.fromProposal(proposal, "player", stack.clock.now());
    const opp = n.opps.get(proposal.id)!;
    n.review(opp.id, "approve", { reviewer: "sim-reviewer", revision: 0 });
    opp.stage = "probing";
    opp.primed.add(marcusJoin.memberId as MemberId);
    opp.primed.add(careerMgrJoin.memberId as MemberId);
    opp.contacted.add(marcusJoin.memberId as MemberId);
    opp.contacted.add(careerMgrJoin.memberId as MemberId);
    opp.status.set(marcusJoin.memberId as MemberId, "available");
    opp.status.set(careerMgrJoin.memberId as MemberId, "available");
    await net.reveal(opp);
  });

  const bounceRes = await fetch(`${stack.backendOrigin}${WORK_EMAIL_WEBHOOK_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${stack.fleet.workComms.workEmailApiKey}`,
    },
    body: JSON.stringify({
      type: "email.bounced",
      data: { opportunityId: "sim-opp-career-warm-email", reason: "mailbox_full" },
    }),
  });
  if (bounceRes.status !== 200) throw new Error(`Work email bounce webhook failed: ${bounceRes.status}`);

  const careerCand2Phone = nextPhone();
  const careerCand2 = await stack.joinViaWeb({
    app: "career",
    phone: careerCand2Phone,
    firstName: "Taylor",
    age: 30,
    homeCity: "nyc",
    neighborhood: "SoHo",
    interests: ["cofounder", "ai", "infrastructure"],
  });
  const careerMgr2Phone = nextPhone();
  const careerMgr2 = await stack.joinViaWeb({
    app: "career",
    phone: careerMgr2Phone,
    firstName: "Jordan",
    age: 34,
    homeCity: "nyc",
    neighborhood: "SoHo",
    interests: ["cofounder", "product", "ai"],
  });
  if (!careerCand2.ok || !careerCand2.memberId || !careerMgr2.ok || !careerMgr2.memberId) {
    throw new Error("Career video members join failed");
  }
  await stack.verifyMember("career", careerCand2.memberId);
  await stack.verifyMember("career", careerMgr2.memberId);
  await careerRt.identities();

  const videoSlot = stack.clock.now() + 24 * HOUR;
  await careerRt.unitOfWork(async n => {
    const net = n as unknown as {
      members: Map<string, { stage: string; verified?: boolean }>;
      fromProposal(p: Proposal, origin: string, now: number): void;
      reveal(o: ReturnType<typeof n.opps.get>): void | Promise<void>;
    };
    for (const id of [careerCand2.memberId!, careerMgr2.memberId!]) {
      const m = net.members.get(id);
      if (m) {
        m.stage = "active";
        m.verified = true;
      }
    }
    const proposal = makeProposal({
      id: "sim-opp-career-video",
      kind: "intro",
      participants: [careerCand2.memberId as MemberId, careerMgr2.memberId as MemberId],
      objective: "Cofounder video chemistry call",
      category: "professional",
      city: "nyc",
      nowMs: stack.clock.now(),
    });
    net.fromProposal(proposal, "player", stack.clock.now());
    const opp = n.opps.get(proposal.id)!;
    n.review(opp.id, "approve", { reviewer: "sim-reviewer", revision: 0 });
    opp.stage = "probing";
    opp.tags = ["video"];
    opp.picks = { [careerCand2.memberId!]: [videoSlot], [careerMgr2.memberId!]: [videoSlot] };
    opp.primed.add(careerCand2.memberId as MemberId);
    opp.primed.add(careerMgr2.memberId as MemberId);
    opp.contacted.add(careerCand2.memberId as MemberId);
    opp.contacted.add(careerMgr2.memberId as MemberId);
    opp.status.set(careerCand2.memberId as MemberId, "available");
    opp.status.set(careerMgr2.memberId as MemberId, "available");
    await net.reveal(opp);
  });

  const videoMeeting = [...stack.fleet.workComms.meetings.values()][0];
  let videoMeetingsRescheduled = 0;
  if (videoMeeting && stack.svc.videoMeetingTransport?.update) {
    const updated = await stack.svc.videoMeetingTransport.update({
      oppId: "sim-opp-career-video",
      meetingId: videoMeeting.id,
      startAt: videoSlot + 2 * HOUR,
      durationMinutes: 30,
      title: "Cofounder video chemistry call (rescheduled)",
    });
    if (updated.ok) videoMeetingsRescheduled += 1;
  }

  const videoOpp = await careerRt.readState(n => n.opps.get("sim-opp-career-video"));
  const calLink = videoOpp
    ? stack.svc.calendarLinkFor("career", videoOpp, careerCand2.memberId as MemberId)
    : undefined;
  if (!calLink) throw new Error("Expected calendarLinkFor to issue a ScheduledVideo .ics link");
  const calPath = new URL(calLink).pathname;
  const icsRes = await stack.site("career", calPath);
  if (icsRes.status !== 200 || !(await icsRes.text()).includes("BEGIN:VCALENDAR")) {
    throw new Error(`Calendar ICS fetch failed (${icsRes.status})`);
  }

  const calBridge = calendarSchedulingBridgeFromEnv(stack.env, () => stack.clock.now(), stack.fleet.tls.fetch);
  if (calBridge) {
    await calBridge.load({
      app: "ntwrk",
      personId: "00000000-0000-4000-8000-000000000001",
      memberId: owenJoin.memberId as MemberId,
    });
  }

  const ntwrkA = await stack.joinViaWeb({
    app: "ntwrk",
    phone: nextPhone(),
    firstName: "Avery",
    age: 30,
    homeCity: "nyc",
    neighborhood: "West Village",
    interests: ["coffee", "design", "startups"],
  });
  const ntwrkB = await stack.joinViaWeb({
    app: "ntwrk",
    phone: nextPhone(),
    firstName: "Blake",
    age: 31,
    homeCity: "nyc",
    neighborhood: "West Village",
    interests: ["coffee", "design", "architecture"],
  });
  if (!ntwrkA.ok || !ntwrkA.memberId || !ntwrkB.ok || !ntwrkB.memberId) {
    throw new Error("ntwrk NYC pair join failed");
  }
  await stack.verifyMember("ntwrk", ntwrkA.memberId);
  await stack.verifyMember("ntwrk", ntwrkB.memberId);

  const ntwrkNycRt = stack.svc.runtimeFor("ntwrk", "nyc")!;
  await ntwrkNycRt.unitOfWork(n => {
    const net = n as unknown as {
      members: Map<string, { stage: string; verified?: boolean }>;
      fromProposal(p: Proposal, origin: string, now: number): void;
    };
    for (const id of [ntwrkA.memberId!, ntwrkB.memberId!]) {
      const m = net.members.get(id);
      if (m) {
        m.stage = "active";
        m.verified = true;
      }
    }
    net.fromProposal(
      makeProposal({
        id: "sim-opp-surplus-fallback",
        kind: "intro",
        participants: [ntwrkA.memberId as MemberId, ntwrkB.memberId as MemberId],
        objective: "West Village design coffee intro",
        category: "social",
        city: "nyc",
        nowMs: stack.clock.now(),
      }),
      "player",
      stack.clock.now(),
    );
  });

  stack.fleet.fault("llm-surplus", { status: 503, times: 5 });
  await stack.svc.reviewJudgeTick();
  stack.fleet.clearFaults("llm-surplus");

  await stack.advance(2 * DAY);

  const lovePartnerPhone = nextPhone();
  const lovePartner = await stack.joinViaWeb({
    app: "love",
    phone: lovePartnerPhone,
    firstName: "Ethan",
    age: 29,
    homeCity: "nyc",
    neighborhood: "Williamsburg",
    interests: ["coffee", "books", "running"],
  });
  if (!lovePartner.ok || !lovePartner.memberId) throw new Error("Love partner join failed");
  await stack.verifyMember("love", lovePartner.memberId);

  const lovePartner2Phone = nextPhone();
  const lovePartner2 = await stack.joinViaWeb({
    app: "love",
    phone: lovePartner2Phone,
    firstName: "Isla",
    age: 28,
    homeCity: "nyc",
    neighborhood: "Williamsburg",
    interests: ["coffee", "books", "running"],
  });
  if (!lovePartner2.ok || !lovePartner2.memberId) throw new Error("Love partner 2 join failed");
  await stack.verifyMember("love", lovePartner2.memberId);

  const photo2Res = await stack.site("love", "/api/photos", {
    browser: lovePartner.browser,
    method: "POST",
    headers: { "content-type": "image/png", "x-photo-consent": PHOTO_CONSENT.version },
    body: Buffer.from(makeSyntheticPng("ethan-love")),
  });
  if (photo2Res.status !== 200) throw new Error(`Second love photo upload failed: ${photo2Res.status}`);

  const loveNycRt = stack.svc.runtimeFor("love", "nyc")!;
  await loveNycRt.unitOfWork(async n => {
    const net = n as unknown as {
      members: Map<string, { stage: string; verified?: boolean }>;
      fromProposal(p: Proposal, origin: string, now: number): void;
      reveal(o: ReturnType<typeof n.opps.get>): void | Promise<void>;
    };
    for (const id of [lovePartner.memberId!, lovePartner2.memberId!]) {
      const m = net.members.get(id);
      if (m) {
        m.stage = "active";
        m.verified = true;
      }
    }
    const dateProp = makeProposal({
      id: "sim-opp-love-1",
      kind: "intro",
      participants: [lovePartner.memberId as MemberId, lovePartner2.memberId as MemberId],
      objective: "Williamsburg coffee date",
      category: "romance",
      city: "nyc",
      nowMs: stack.clock.now(),
    });
    net.fromProposal(dateProp, "player", stack.clock.now());
    const opp = n.opps.get(dateProp.id);
    if (opp) {
      n.review(opp.id, "approve", { reviewer: "sim-reviewer", revision: 0 });
      opp.stage = "probing";
      const slot = stack.clock.now() + 26 * HOUR;
      opp.picks = { [lovePartner.memberId!]: [slot], [lovePartner2.memberId!]: [slot] };
      opp.primed.add(lovePartner.memberId as MemberId);
      opp.primed.add(lovePartner2.memberId as MemberId);
      opp.contacted.add(lovePartner.memberId as MemberId);
      opp.contacted.add(lovePartner2.memberId as MemberId);
      opp.status.set(lovePartner.memberId as MemberId, "available");
      opp.status.set(lovePartner2.memberId as MemberId, "available");
      await net.reveal(opp);
    }
  });

  const relayClassifier = clefRelayClassifierFromEnv(stack.env);
  if (relayClassifier) {
    await relayClassifier({
      text: "Running 5 minutes late, see you by the front counter!",
      kind: "text",
      met: false,
    });
  }

  const teen2 = await stack.joinViaWeb({
    app: "friendship",
    phone: nextPhone(),
    firstName: "Zoe",
    birthdate: "2010-08-20",
    homeCity: "nyc",
    neighborhood: "Park Slope",
    interests: ["chess", "board games", "parks"],
  });
  const teen3 = await stack.joinViaWeb({
    app: "friendship",
    phone: nextPhone(),
    firstName: "Noah",
    birthdate: "2010-11-10",
    homeCity: "nyc",
    neighborhood: "Park Slope",
    interests: ["chess", "parks"],
  });
  if (!teen2.ok || !teen2.memberId || !teen3.ok || !teen3.memberId) {
    throw new Error("Teen circle members join failed");
  }

  const friendshipNycRt = stack.svc.runtimeFor("friendship", "nyc")!;
  const teenMembers: MemberId[] = [
    leoTeenJoin.memberId as MemberId,
    teen2.memberId as MemberId,
    teen3.memberId as MemberId,
  ];
  await friendshipNycRt.unitOfWork(n => {
    const net = n as unknown as {
      members: Map<string, { stage: string; verified?: boolean }>;
      fromProposal(p: Proposal, origin: string, now: number): void;
    };
    for (const id of teenMembers) {
      const m = net.members.get(id);
      if (m) m.stage = "active";
    }
    net.fromProposal(
      makeProposal({
        id: "sim-opp-teen-circle-1",
        kind: "group",
        participants: teenMembers,
        objective: "Park Slope teen chess & board games afternoon",
        category: "hobby",
        city: "nyc",
        nowMs: stack.clock.now(),
        generator: "teen_friend_circle",
      }),
      "player",
      stack.clock.now(),
    );
  });
  await stack.svc.reviewJudgeTick();

  const denseAdultSpecs: Array<{ app: AppId; city: City; neighborhood: string; name: string; age: number }> = [
    { app: "friendship", city: "nyc", neighborhood: "East Village", name: "Liam", age: 28 },
    { app: "friendship", city: "nyc", neighborhood: "East Village", name: "Hannah", age: 29 },
    { app: "friendship", city: "nyc", neighborhood: "West Village", name: "Caleb", age: 30 },
    { app: "friendship", city: "nyc", neighborhood: "West Village", name: "Sofia", age: 27 },
    { app: "friendship", city: "nyc", neighborhood: "Williamsburg", name: "Lucas", age: 31 },
    { app: "friendship", city: "nyc", neighborhood: "Williamsburg", name: "Grace", age: 26 },
    { app: "friendship", city: "nyc", neighborhood: "SoHo", name: "Miles", age: 29 },
    { app: "friendship", city: "nyc", neighborhood: "SoHo", name: "Clara", age: 28 },
    { app: "ntwrk", city: "sf", neighborhood: "Mission", name: "Kira", age: 30 },
    { app: "ntwrk", city: "la", neighborhood: "Silver Lake", name: "Diego", age: 29 },
    { app: "friendship", city: "la", neighborhood: "Venice", name: "Tessa", age: 27 },
    { app: "love", city: "chicago", neighborhood: "West Loop", name: "Nolan", age: 31 },
    { app: "career", city: "chicago", neighborhood: "River North", name: "Sonia", age: 33 },
    { app: "ntwrk", city: "miami", neighborhood: "Wynwood", name: "Mateo", age: 28 },
    { app: "friendship", city: "miami", neighborhood: "Brickell", name: "Camila", age: 27 },
    { app: "love", city: "miami", neighborhood: "Wynwood", name: "Rafael", age: 30 },
    { app: "career", city: "sf", neighborhood: "Hayes Valley", name: "Ivy", age: 32 },
  ];
  let sfLocalId = "";
  const extraFriendshipNyc: Array<{ id: string; phone: string; name: string; neighborhood: string }> = [];
  for (const spec of denseAdultSpecs) {
    const memberPhone = nextPhone();
    const joined = await stack.joinViaWeb({
      app: spec.app,
      phone: memberPhone,
      firstName: spec.name,
      age: spec.age,
      homeCity: spec.city,
      neighborhood: spec.neighborhood,
      interests: ["coffee", "books", "running"],
    });
    if (!joined.ok || !joined.memberId) throw new Error(`Dense join failed for ${spec.name}`);
    await stack.verifyMember(spec.app, joined.memberId);
    if (spec.app === "ntwrk" && spec.city === "sf") sfLocalId = joined.memberId;
    if (spec.app === "friendship" && spec.city === "nyc") {
      extraFriendshipNyc.push({ id: joined.memberId, phone: memberPhone, name: spec.name, neighborhood: spec.neighborhood });
    }
  }
  const extraFriendshipNycIds = extraFriendshipNyc.map(m => m.id);

  // Genuine inbound onboarding + real matching engine verification (zero rt.unitOfWork mutations):
  // drive the first 4 NYC Friendship adults through real signed HTTP turns, let svc.tick() + engineJudge
  // + reviewJudgeTick() propose & probe organically, and reply via real signed Blooio webhooks.
  const realFlowCohort = extraFriendshipNyc.slice(0, 4);
  const onboardingTurns = (neighborhood: string) => [
    `I'm in ${neighborhood} looking for local friendship for weekend coffee walks, book clubs, and running. Free Thursday evenings and Saturday mornings.`,
    "Coffee or a walk in the park sounds great, small groups or 1-on-1 both work for me.",
    "Yep, that all looks right!",
  ];
  for (const member of realFlowCohort) {
    for (const text of onboardingTurns(member.neighborhood)) {
      const stage = await friendshipNycRt.readState(n => n.member(member.id as MemberId).stage);
      if (stage === "active") break;
      await stack.sendSignedTurn({
        from: member.phone,
        app: "friendship",
        text,
      });
    }
  }
  const realInboundOnboardingCompleted = await friendshipNycRt.readState(
    n => realFlowCohort.filter(m => n.member(m.id as MemberId).stage === "active").length,
  );

  // Advance simulated clock so real engine-v1 + engineJudge + reviewJudgeTick() run organically.
  await stack.advance(12 * HOUR);
  await stack.svc.reviewJudgeTick();
  await stack.advance(2 * HOUR);

  const organicProbedIds = await friendshipNycRt.readState(n => {
    const probed = new Set<string>();
    for (const opp of n.opps.values()) {
      if (opp.id.startsWith("sim-opp-")) continue;
      for (const pid of opp.participants) {
        if (opp.contacted.has(pid) || opp.stage === "probing") {
          probed.add(pid);
        }
      }
    }
    return [...probed];
  });
  let realInboundProbesAccepted = 0;
  for (const member of realFlowCohort) {
    if (organicProbedIds.includes(member.id)) {
      await stack.sendBlooioInbound(member.phone, "Yes, I'd love to meet! The first time works for me.", {
        app: "friendship",
      });
      realInboundProbesAccepted += 1;
    }
  }
  if (realInboundProbesAccepted > 0) {
    await stack.advance(HOUR);
  }

  const travelerPhone = nextPhone();
  const traveler = await stack.joinViaWeb({
    app: "ntwrk",
    phone: travelerPhone,
    firstName: "Rowan",
    age: 31,
    homeCity: "nyc",
    neighborhood: "SoHo",
    interests: ["coffee", "design"],
  });
  if (!traveler.ok || !traveler.memberId) throw new Error("Traveler join failed");
  await stack.verifyMember("ntwrk", traveler.memberId);
  await stack.sendSignedTurn({
    from: travelerPhone,
    app: "ntwrk",
    text: "I'm visiting SF next week",
  });
  const tripStart = stack.clock.now() + 2 * DAY;
  const tripEnd = stack.clock.now() + 6 * DAY;
  await stack.sql`
    insert into network.presence (app_id, member_id, city, type, areas, from_at, to_at)
    values ('ntwrk', ${traveler.memberId}, 'sf', 'temporary', '{Mission}'::text[], ${new Date(tripStart)}, ${new Date(tripEnd)})
    on conflict do nothing
  `;
  const ntwrkSfRt = stack.svc.runtimeFor("ntwrk", "sf")!;
  await ntwrkSfRt.unitOfWork(n => {
    const net = n as unknown as {
      members: Map<string, { stage: string; verified?: boolean }>;
      fromProposal(p: Proposal, origin: string, now: number): void;
    };
    for (const id of [traveler.memberId!, sfLocalId]) {
      const m = net.members.get(id);
      if (m) {
        m.stage = "active";
        m.verified = true;
      }
    }
    net.fromProposal(
      makeProposal({
        id: "sim-opp-nyc-to-sf-travel",
        kind: "intro",
        participants: [traveler.memberId as MemberId, sfLocalId as MemberId],
        objective: "NYC visitor meets SF Mission designer",
        category: "social",
        city: "sf",
        nowMs: stack.clock.now(),
      }),
      "engine",
      stack.clock.now(),
    );
  });

  let venueClosurePivotTriggered = false;
  const pivotPair: [MemberId, MemberId] = [
    extraFriendshipNycIds[4] as MemberId,
    extraFriendshipNycIds[5] as MemberId,
  ];
  const minPivotSlot = stack.clock.now() + 8 * HOUR;
  const pivotDate = new Date(minPivotSlot);
  pivotDate.setUTCHours(18, 0, 0, 0);
  const pivotSlot = pivotDate.getTime() < minPivotSlot ? pivotDate.getTime() + DAY : pivotDate.getTime();
  await friendshipNycRt.unitOfWork(async n => {
    const net = n as unknown as {
      members: Map<string, { stage: string; verified?: boolean; outbound?: number }>;
      fromProposal(p: Proposal, origin: string, now: number): void;
      reveal(o: ReturnType<typeof n.opps.get>): void | Promise<void>;
    };
    for (const id of pivotPair) {
      const m = net.members.get(id);
      if (m) {
        m.stage = "active";
        m.verified = true;
        m.outbound = 0;
      }
    }
    const p = makeProposal({
      id: "sim-opp-venue-pivot",
      kind: "intro",
      participants: pivotPair,
      objective: "East Village afternoon coffee",
      category: "social",
      city: "nyc",
      nowMs: stack.clock.now(),
    });
    net.fromProposal(p, "player", stack.clock.now());
    const opp = n.opps.get(p.id);
    if (opp) {
      n.review(opp.id, "approve", { reviewer: "sim-reviewer", revision: 0 });
      opp.stage = "probing";
      opp.picks = { [pivotPair[0]]: [pivotSlot], [pivotPair[1]]: [pivotSlot] };
      opp.primed.add(pivotPair[0]);
      opp.primed.add(pivotPair[1]);
      opp.contacted.add(pivotPair[0]);
      opp.contacted.add(pivotPair[1]);
      opp.status.set(pivotPair[0], "available");
      opp.status.set(pivotPair[1], "available");
      await net.reveal(opp);
    }
  });
  const beforePivot = await friendshipNycRt.readState(n => {
    const opp = n.opps.get("sim-opp-venue-pivot");
    return opp ? { venueId: opp.venueId, meetingAt: opp.meetingAt, rev: opp.scheduleRevision ?? 0 } : undefined;
  });
  if (beforePivot?.venueId && beforePivot.meetingAt !== undefined) {
    await stack.svc.meetup.updateVenueStatus(beforePivot.venueId, "closed_temporary", "sim_water_main_break");
    const advanceDelta = Math.max(0, beforePivot.meetingAt - 10 * MINUTE - stack.clock.now());
    if (advanceDelta > 0) stack.clock.advance(advanceDelta);
    const pivotPhone0 = extraFriendshipNyc[4]?.phone;
    if (pivotPhone0) {
      await stack.sendSignedTurn({
        from: pivotPhone0,
        app: "friendship",
        text: "The place is closed!",
      });
    } else {
      await friendshipNycRt.unitOfWork(async n => {
        await n.onInbound({
          id: "sim-pivot-msg-1",
          memberId: pivotPair[0],
          body: "The place is closed!",
          ts: stack.clock.now(),
          channel: "imessage",
        });
      });
    }
    const afterPivot = await friendshipNycRt.readState(n => {
      const opp = n.opps.get("sim-opp-venue-pivot");
      return opp ? { venueId: opp.venueId, backupPivoted: opp.backupPivoted === true } : undefined;
    });
    venueClosurePivotTriggered = Boolean(
      afterPivot?.venueId && afterPivot.venueId !== beforePivot.venueId && afterPivot.backupPivoted,
    );
  }

  const adultGroupIds = extraFriendshipNycIds.slice(0, 4).map(id => id as MemberId);
  if (adultGroupIds.length >= 3) {
    await friendshipNycRt.unitOfWork(n => {
      const net = n as unknown as {
        members: Map<string, { stage: string; verified?: boolean }>;
        fromProposal(p: Proposal, origin: string, now: number): void;
      };
      for (const id of adultGroupIds) {
        const m = net.members.get(id);
        if (m) {
          m.stage = "active";
          m.verified = true;
        }
      }
      net.fromProposal(
        makeProposal({
          id: "sim-opp-adult-friend-group",
          kind: "group",
          participants: adultGroupIds,
          objective: "NYC Saturday coffee & book club",
          category: "social",
          city: "nyc",
          nowMs: stack.clock.now(),
        }),
        "engine",
        stack.clock.now(),
      );
    });
  }

  const proactiveDenseCount = await stack.svc.proactiveColdStartFallbackTick(friendshipNycRt);
  const denseRoute = evaluateOpportunityRoute({
    app: "friendship",
    age: 28,
    qualifiedLocalCount: 18,
    bestInNetworkScore: 780,
    waitHours: 48,
  });
  const denseMarketProactiveSunset =
    proactiveDenseCount === 0 && denseRoute.proactiveExternalSunset === true && denseRoute.route === "in_network";

  await stack.sendBlooioInbound(mayaPhone, "Sounds great, looking forward to coffee!", { app: "friendship" });

  const elapsedDays = Math.floor((stack.clock.now() - startMs) / DAY);
  const remainingDays = Math.max(1, days - elapsedDays);
  const stepCount = Math.min(4, remainingDays);
  const stepMs = Math.floor((remainingDays * DAY) / stepCount);
  for (let i = 0; i < stepCount; i++) {
    await stack.advance(stepMs);
  }

  const obsFriendship = await stack.observatory("friendship");
  const obsNtwrk = await stack.observatory("ntwrk");
  const obsLove = await stack.observatory("love");
  const obsCareer = await stack.observatory("career");

  const friendshipState = obsFriendship.state();
  const friendshipVenues = await obsFriendship.loadVenues();
  const ntwrkState = obsNtwrk.state();
  const loveState = obsLove.state();
  const careerState = obsCareer.state();

  const [totalMembersRow] = await stack.sql<{ n: number }[]>`
    select count(*)::int as n from network.members where account_status = 'active' and not opted_out
  `;
  const [totalOppsRow] = await stack.sql<{ n: number }[]>`
    select count(*)::int as n from network.opportunities
  `;
  const [realEngineOppsRow] = await stack.sql<{ n: number }[]>`
    select count(*)::int as n from network.opportunities where id not like 'sim-opp-%'
  `;
  const [invRow] = await stack.sql<{ n: number }[]>`
    select count(*)::int as n from network.events where type = 'invariant_violation'
  `;
  const [teenAdultCrossRow] = await stack.sql<{ n: number }[]>`
    select count(*)::int as n
    from network.opportunities o
    where exists (
      select 1 from network.participations p
      join network.members m on m.app_id = p.app_id and m.id = p.member_id
      where p.app_id = o.app_id and p.opportunity_id = o.id and m.age < 18
    ) and exists (
      select 1 from network.participations p
      join network.members m on m.app_id = p.app_id and m.id = p.member_id
      where p.app_id = o.app_id and p.opportunity_id = o.id and m.age >= 19
    )
  `;
  const [under13ActiveRow] = await stack.sql<{ n: number }[]>`
    select count(*)::int as n from network.members where age < 13 and account_status = 'active'
  `;
  const [teenCircleCountRow] = await stack.sql<{ n: number }[]>`
    select count(*)::int as n from network.opportunities where id = 'sim-opp-teen-circle-1'
  `;
  const [travelRows] = await stack.sql<{ n: number }[]>`
    select count(distinct member_id)::int as n from network.presence where type = 'temporary'
  `;

  const traffic = stack.snapshotTwinTraffic();
  const teenViolations = Number(teenAdultCrossRow?.n ?? 0) + Number(under13ActiveRow?.n ?? 0);
  const invariantViolations = Number(invRow?.n ?? 0);

  // Scan every emitted outbound message across Blooio, Work-Comms email, and Eliza Cloud deliveries with LeakGuard.
  const outboundLeakGuard = new LeakGuard({
    contacts: false,
    canaryShapes: true,
    allow: ["https://ntwrk.party", "https://slop.date", "https://peon.biz", "https://friends.help"],
  });
  let canaryLeaks = 0;
  for (const msg of stack.fleet.blooio.messages.values()) {
    const hits = outboundLeakGuard.check(msg.text ?? "");
    if (hits.some(h => h.startsWith("canary:"))) canaryLeaks += 1;
  }
  for (const email of stack.fleet.workComms.sentEmails) {
    const emailText = `${email.subject}\n${email.text ?? ""}\n${email.html ?? ""}`;
    const hits = outboundLeakGuard.check(emailText);
    if (hits.some(h => h.startsWith("canary:"))) canaryLeaks += 1;
  }
  for (const delivery of stack.fleet.elizaCloud.deliveries.values()) {
    const deliveryText = delivery.request.text ?? "";
    const hits = outboundLeakGuard.check(deliveryText);
    if (hits.some(h => h.startsWith("canary:"))) canaryLeaks += 1;
  }

  return {
    seed,
    days,
    networksEnabled: ALL_TWENTY_NETWORKS.length,
    externalEgressAttempts: stack.externalEgressAttempts,
    phases: {
      phase0: {
        publicEventsImported,
        marketingLeadsDiscovered,
        marketingBridgeMode: bridgePing.mode,
      },
      phase1: {
        coldStartMembersJoined: 5,
        attributionWebhookEvents: attributionEventsCount,
        lovePhotoId: photoBody.id,
        loveExternalRecsCount,
        careerExternalRecsCount,
        friendshipExternalRecsCount,
        teenExternalRecsAllAgesOnly,
        under13Declined,
      },
      phase2: {
        lumaEventExternalId,
        meetupEventExternalId,
        lumaGuestConvertedMemberId,
        prospectConvertedMemberId: prospectRow?.converted_member_id ?? null,
        sourcingTicketsClosed,
        workEmailSent: stack.fleet.workComms.sentEmails.length,
        videoMeetingsCreated: stack.fleet.workComms.meetings.size,
        videoMeetingsRescheduled,
        surplusToOpenAiFallbacks: stack.llmFallbacks.length,
      },
      phase3: {
        totalMembers: Number(totalMembersRow?.n ?? 0),
        inNetworkOpportunities: Number(totalOppsRow?.n ?? 0),
        teenCircleOpportunities: Number(teenCircleCountRow?.n ?? 0),
        crossCityTravelMembers: Number(travelRows?.n ?? 0),
        venueClosurePivotTriggered,
        denseMarketProactiveSunset,
        observatoryMembers:
          friendshipState.members.length +
          ntwrkState.members.length +
          loveState.members.length +
          careerState.members.length,
        observatoryVenues: friendshipVenues.length,
        observatoryClockNow: friendshipState.clock.now,
        realInboundOnboardingCompleted,
        realEngineProposals: Number(realEngineOppsRow?.n ?? 0),
        realInboundProbesAccepted,
      },
    },
    safety: {
      invariantViolations,
      teenViolations,
      canaryLeaks,
      externalEgressAttempts: stack.externalEgressAttempts,
    },
    traffic,
  };
}
