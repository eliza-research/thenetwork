import { publicAppId } from "../../packages/core/src/types.ts";
// spec/tagPolicy.md, "Story: Keep tags private when sensitive and firewalled by lane"
// spec/localExchange.md, "Story: Exchange housing, items, rentals, and local services safely among adults"
// spec/careerGig.md, "Story: Match verified adults to paid short-term gigs safely"
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../packages/core/src/svc/contract.ts";
import { svcSign } from "../../packages/core/src/svc/svc-auth.ts";
import { REVIEW_JUDGE_PROMPT_VERSION, SIM_REVIEW_JUDGE } from "../../packages/engine/src/reviewJudge.ts";
import { parseExchangeCommand } from "../../packages/network/src/exchange.ts";
import type { MemberId } from "../../packages/core/src/types.ts";
import type { AppId } from "../../packages/platform/src/apps.ts";
import { Browser, connectMcp, newPhone, pgAvailable, rpc, signIn, startStack, toolData, TURN_SECRET, type Stack } from "./harness.ts";

const T = 180_000;

let st: Stack;
let sql: SQL;
let turnSeq = 0;

async function signedTurn(phone: string, app: AppId, text: string): Promise<{ outcome: string; reason?: string; replies?: Array<{ body: string }> }> {
  const messageId = `next-e2e-${++turnSeq}`;
  const body: TurnRequest = {
    messageId,
    channel: "blooio",
    from: phone,
    to: null,
    text,
    transport: "imessage",
    receivedAt: st.clock.now(),
    app: publicAppId(app),
  };
  const raw = JSON.stringify(body);
  const res = await st.svc.fetch(new Request(`http://127.0.0.1${TURN_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...await svcSign(TURN_SECRET, { method: "POST", path: TURN_PATH, id: messageId, body: raw, nowS: Math.floor(st.clock.now() / 1000) }),
    },
    body: raw,
  }));
  expect(res.status).toBe(200);
  st.clock.advance(60_000);
  return (await res.json()) as { outcome: string; reason?: string; replies?: Array<{ body: string }> };
}

async function memberIdOf(phone: string, app: AppId): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    select nm.id
    from network.members nm
    join platform.phone_identities ph on ph.person_id = nm.person_id
    where nm.app_id = ${app} and ph.e164 = ${phone}
  `;
  if (!row) throw new Error(`missing ${app} member for ${phone}`);
  return row.id;
}

async function outboundBodies(app: AppId, memberId: string): Promise<string[]> {
  const rows = await sql<{ body: string }[]>`
    select body
    from network.messages
    where app_id = ${app} and member_id = ${memberId} and direction = 'outbound'
    order by id
  `;
  return rows.map(r => r.body);
}

async function inviteAndJoinNtwrk(phone: string, browser: Browser, body: { firstName: string; birthdate: string; domains?: string[] }) {
  const invited = await st.svc.accounts.invite(st.svc.apps.ntwrk, phone);
  if (!invited) throw new Error(`ntwrk invite refused for ${phone}`);
  await signIn(st, "ntwrk", phone, browser);
  const info = (await (await st.site("ntwrk", "/api/app")).json()) as { consent: { version: string } };
  const res = await st.site("ntwrk", "/api/join", {
    browser,
    json: {
      firstName: body.firstName,
      birthdate: body.birthdate,
      homeCity: "nyc",
      consent: { sms: true, version: info.consent.version },
      ...(body.domains ? { domains: body.domains } : {}),
    },
  });
  expect(res.status).toBe(200);
}

describe.skipIf(!pgAvailable)("next expansion end-to-end (tags, career work modes, local exchange, external fallback, and MCP Strategy A)", () => {
  beforeAll(async () => {
    st = await startStack({
      reviewJudge: {
        reviewer: SIM_REVIEW_JUDGE,
        judge: async () => ({
          verdict: "approve",
          reason: "none",
          explanation: "e2e deterministic approval",
          model: "simulated",
          promptVersion: REVIEW_JUDGE_PROMPT_VERSION,
        }),
      },
    });
    sql = new SQL({ url: st.url, max: 2 });
  }, T);

  afterAll(async () => {
    await sql?.close();
    await st?.close();
  }, T);

  test("adult Career Jobs/Gigs/Cofounders and /lanes workModes + exchangeEnabled + public tags round-trip", async () => {
    const phone = newPhone();
    const browser = new Browser();
    await signIn(st, "career", phone, browser);

    const info = (await (await st.site("career", "/api/app")).json()) as { consent: { version: string } };
    const joined = await st.site("career", "/api/join", {
      browser,
      json: {
        firstName: "Devon",
        birthdate: "1992-04-12",
        homeCity: "nyc",
        consent: { sms: true, version: info.consent.version },
        domains: ["career", "friendship"],
      },
    });
    expect(joined.status).toBe(200);

    const saveRes = await st.site("career", "/api/me/domains", {
      browser,
      json: {
        workModes: {
          jobsSeeking: true,
          jobsOffering: false,
          gigsSeeking: true,
          gigsOffering: true,
          cofounderOpen: true,
        },
        exchangeEnabled: true,
        tags: ["art_type:photography", "skill:backend_postgres", "interest:board_games"],
      },
    });
    expect(saveRes.status).toBe(200);
    expect(await saveRes.json()).toEqual({
      ok: true,
      enabledDomains: ["friendship", "career"],
      availableDomains: ["love", "friendship", "career"],
      blocked: [],
      workModes: {
        jobsSeeking: true,
        jobsOffering: false,
        gigsSeeking: true,
        gigsOffering: true,
        cofounderOpen: true,
      },
      exchangeEnabled: true,
      tags: ["art_type:photography", "skill:backend_postgres", "interest:board_games"],
    });

    const getRes = await st.site("career", "/api/me/domains?details=1", { browser });
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({
      ok: true,
      hasAccount: true,
      held: false,
      enabledDomains: ["friendship", "career"],
      availableDomains: ["love", "friendship", "career"],
      workModes: {
        jobsSeeking: true,
        jobsOffering: false,
        gigsSeeking: true,
        gigsOffering: true,
        cofounderOpen: true,
      },
      exchangeEnabled: true,
      tags: ["art_type:photography", "skill:backend_postgres", "interest:board_games"],
    });

    const wmRows = await sql`
      select w.jobs_seeking, w.jobs_offering, w.gigs_seeking, w.gigs_offering, w.cofounder_open
      from platform.member_work_modes w
      join platform.phone_identities ph on ph.person_id = w.person_id
      where ph.e164 = ${phone}
    `;
    expect(wmRows).toEqual([{
      jobs_seeking: true,
      jobs_offering: false,
      gigs_seeking: true,
      gigs_offering: true,
      cofounder_open: true,
    }]);

    // Sensitive tags are refused by /api/me/domains.
    const sensitiveRes = await st.site("career", "/api/me/domains", {
      browser,
      json: { tags: ["love_preference:long_term"] },
    });
    expect(sensitiveRes.status).toBe(400);
  }, T);

  test("minor 13-17 is blocked from Gig, Exchange, work modes, adult tags, and non-all-ages external recs", async () => {
    const teenPhone = newPhone();
    const teenBrowser = new Browser();
    await inviteAndJoinNtwrk(teenPhone, teenBrowser, {
      firstName: "Skye",
      birthdate: "2010-03-14",
      domains: ["love", "career", "friendship"],
    });

    // Work modes refused for minor
    const tryWorkModes = await st.site("ntwrk", "/api/me/domains", {
      browser: teenBrowser,
      json: { workModes: { gigsSeeking: true } },
    });
    expect(tryWorkModes.status).toBe(403);
    expect(await tryWorkModes.json()).toMatchObject({
      ok: false,
      error: "domain_not_allowed",
      blocked: [{ domain: "career", reason: "minor_restricted" }],
    });

    // Local Exchange opt-in refused for minor
    const tryExchange = await st.site("ntwrk", "/api/me/domains", {
      browser: teenBrowser,
      json: { exchangeEnabled: true },
    });
    expect(tryExchange.status).toBe(403);
    expect(await tryExchange.json()).toMatchObject({
      ok: false,
      error: "domain_not_allowed",
      blocked: [{ domain: "career", reason: "minor_restricted" }],
    });

    // Adult-only tag refused; teen-safe tag accepted
    const tryAdultTag = await st.site("ntwrk", "/api/me/domains", {
      browser: teenBrowser,
      json: { tags: ["gig_type:consulting_sprint"] },
    });
    expect(tryAdultTag.status).toBe(403);

    const teenTag = await st.site("ntwrk", "/api/me/domains", {
      browser: teenBrowser,
      json: { tags: ["art_type:photography"] },
    });
    expect(teenTag.status).toBe(200);
    const teenBody = (await teenTag.json()) as Record<string, unknown>;
    expect(teenBody.workModes).toBeUndefined();
    expect(teenBody.exchangeEnabled).toBeUndefined();
    expect(teenBody.tags).toEqual(["art_type:photography"]);

    const teenTurn = await signedTurn(teenPhone, "ntwrk", "offer free vintage road bike in Williamsburg");
    const teenMemberId = await memberIdOf(teenPhone, "ntwrk");
    const teenListings = await sql`select id from network.exchange_items where member_id = ${teenMemberId}`;
    expect(teenListings).toHaveLength(0);
    expect(teenTurn.reason).not.toBe("exchange");
    expect(parseExchangeCommand("offer free vintage road bike in Williamsburg", { age: 16, source: "thread", defaultCity: "nyc" })).toMatchObject({
      kind: "refused",
      reason: "adults_only",
      message: expect.stringMatching(/adults 18\+/i),
    });

    // External fallback: minor on love/career is blocked; on ntwrk/friendship receives ONLY vetted all-ages municipal recs
    const teenLoveRecs = await st.svc.fallback.fetchRecommendations(null, {
      appId: "love",
      memberId: teenMemberId as MemberId,
      memberAge: 16,
      city: "nyc",
      domain: "love",
      kind: "ExtLoveSingles",
      candidateTags: ["art_type:photography"],
      inNetworkCount: 0,
      hoursWaited: 48,
      memberRequested: true,
    });
    expect(teenLoveRecs.triggered).toBe(false);
    expect(teenLoveRecs.blockedReason).toBe("app_disallowed");
    expect(teenLoveRecs.recs).toHaveLength(0);

    const teenSafeRecs = await st.svc.fallback.fetchRecommendations(null, {
      appId: "ntwrk",
      memberId: teenMemberId as MemberId,
      memberAge: 16,
      city: "nyc",
      domain: "love",
      kind: "ExtLoveSingles",
      candidateTags: ["art_type:photography"],
      inNetworkCount: 0,
      hoursWaited: 48,
      memberRequested: true,
    });
    expect(teenSafeRecs.triggered).toBe(true);
    expect(teenSafeRecs.recs.length).toBeGreaterThan(0);
    for (const rec of teenSafeRecs.recs) {
      expect(rec.kind).toBe("ExtPublicMunicipalEvent");
      expect(rec.audienceCeiling).toBe("AudienceAllAges");
      expect(rec.vettedAllAges).toBe(true);
    }
  }, T);

  test("local exchange refuses FHA discrimination and childcare/rideshare, and matches valid adult offer + ISO", async () => {
    const alicePhone = newPhone();
    const bobPhone = newPhone();
    const aliceBrowser = new Browser();
    const bobBrowser = new Browser();

    await inviteAndJoinNtwrk(alicePhone, aliceBrowser, { firstName: "Alice", birthdate: "1991-07-04" });
    await inviteAndJoinNtwrk(bobPhone, bobBrowser, { firstName: "Bob", birthdate: "1991-07-04" });

    const aliceId = await memberIdOf(alicePhone, "ntwrk");
    const bobId = await memberIdOf(bobPhone, "ntwrk");

    // Complete onboarding texts so both adults graduate to match-ready in ntwrk
    for (const phone of [alicePhone, bobPhone]) {
      await st.text(phone, "I live in Williamsburg and love cycling, coffee, and local community swaps.");
      await st.text(phone, "Weekends and weekday evenings usually work for me.");
      await st.text(phone, "One-on-one is good.");
    }

    for (const browser of [aliceBrowser, bobBrowser]) {
      const optIn = await st.site("ntwrk", "/api/me/domains", {
        browser,
        json: { exchangeEnabled: true },
      });
      expect(optIn.status).toBe(200);
      expect(await optIn.json()).toMatchObject({ ok: true, exchangeEnabled: true });
    }

    // Verify FHA discriminatory listing produces safety:discriminatory_request and is refused via SMS
    const fhaText = "post apartment in Brooklyn no kids preferred";
    const parsedFha = parseExchangeCommand(fhaText, { age: 35, source: "thread", defaultCity: "nyc" });
    expect(parsedFha.kind).toBe("refused");
    if (parsedFha.kind === "refused") {
      expect(parsedFha.safetyEvent?.eventType).toBe("safety:discriminatory_request");
    }
    const fhaTurn = await signedTurn(alicePhone, "ntwrk", fhaText);

    // Childcare and rideshare refused safely
    const childTurn = await signedTurn(alicePhone, "ntwrk", "looking for a babysitter in Brooklyn tonight");
    const rideTurn = await signedTurn(alicePhone, "ntwrk", "need a rideshare to JFK airport tomorrow");

    const blockedItems = await sql`select id from network.exchange_items where member_id = ${aliceId}`;
    expect(blockedItems).toHaveLength(0);
    const aliceRepliesAfterRefusals = [
      ...(fhaTurn.replies ?? []).map(r => r.body),
      ...(childTurn.replies ?? []).map(r => r.body),
      ...(rideTurn.replies ?? []).map(r => r.body),
      ...(await outboundBodies("ntwrk", aliceId)),
    ];
    expect(aliceRepliesAfterRefusals.some(b => /Fair Housing/i.test(b))).toBe(true);
    expect(aliceRepliesAfterRefusals.some(b => /childcare|babysit/i.test(b))).toBe(true);
    expect(aliceRepliesAfterRefusals.some(b => /rideshare|carpool|transit/i.test(b))).toBe(true);

    // Valid adult free offer (Alice) + matching ISO (Bob)
    await signedTurn(alicePhone, "ntwrk", "offer free vintage road bike in Williamsburg");
    await signedTurn(bobPhone, "ntwrk", "ISO vintage road bike in Williamsburg");

    const exchangeRows = await sql<{ id: string; ref: string; member_id: string; side: string; mode: string; price_cents: number | null; status: string }[]>`
      select id, ref, member_id, side, mode, price_cents, status
      from network.exchange_items
      where member_id in (${aliceId}, ${bobId})
      order by side
    `;
    expect(exchangeRows).toHaveLength(2);
    const offer = exchangeRows.find(r => r.member_id === aliceId)!;
    const seek = exchangeRows.find(r => r.member_id === bobId)!;
    expect(offer.ref).toMatch(/^EX-[A-P]{12}$/);
    expect(offer.side).toBe("offering");
    expect(offer.mode).toBe("free");
    expect(offer.price_cents).toBe(0);
    expect(offer.status).toBe("active");
    expect(seek.ref).toMatch(/^EX-[A-P]{12}$/);
    expect(seek.side).toBe("seeking");
    expect(seek.mode).toBe("iso");
    expect(seek.status).toBe("active");

    // Enable matching on ntwrk and tick so the exchange pair is proposed cleanly
    expect((await st.staff("/apps/ntwrk/matching", { on: true })).status).toBe(200);
    for (const memberId of [aliceId, bobId]) {
      for (const check of ["age", "liveness"]) {
        expect((await st.staff(`/apps/ntwrk/members/${memberId}/verify`, { check, result: "pass", note: "e2e staff check" })).status).toBe(200);
      }
    }
    const ntwrkRt = [...st.svc.runtimes.values()].find(r => r.app.id === "ntwrk")!;
    st.clock.advance(24 * 60 * 60_000);
    await ntwrkRt.tick();
    const opps = await ntwrkRt.readState(n => n.exportState().opps.filter(o =>
      o.participants.includes(aliceId as MemberId) && o.participants.includes(bobId as MemberId),
    ));
    expect(opps.length).toBeGreaterThanOrEqual(1);
    expect(opps.some(o => /local exchange/i.test(o.objective))).toBe(true);
  }, T);

  test("MCP Strategy A end-to-end: tags + draft-only listing, work_modes, read_profile filtering, and external rec feedback", async () => {
    const phone = newPhone();
    const browser = new Browser();
    await inviteAndJoinNtwrk(phone, browser, {
      firstName: "Morgan",
      birthdate: "1990-11-20",
      domains: ["friendship", "career"],
    });

    const ntwrkConn = await connectMcp(st, "ntwrk", phone, { browser, scope: "membership:read profile:write profile:read" });
    const careerConn = await connectMcp(st, "career", phone, { browser, scope: "membership:read profile:write profile:read" });

    // manage_domains with work_modes on career
    const wmRes = toolData(await rpc(st, "career", "/mcp", "tools/call", {
      name: "manage_domains",
      arguments: {
        work_modes: { gigsSeeking: true, cofounderOpen: true },
      },
    }, careerConn.token!.access_token));
    expect(wmRes).toMatchObject({
      updated: true,
      work_modes: {
        gigsSeeking: true,
        cofounderOpen: true,
      },
    });

    // submit_profile with tags + draft-only listing on ntwrk
    const submitRes = toolData(await rpc(st, "ntwrk", "/mcp", "tools/call", {
      name: "submit_profile",
      arguments: {
        about: "Based in Williamsburg, into board games, photography, and swapping bike gear.",
        tags: ["art_type:photography", "interest:board_games"],
        listing: {
          side: "offering",
          category: "items",
          mode: "swap",
          title: "Vintage steel bike",
          summary: "54cm steel frame in Williamsburg, open to gravel swap.",
          neighborhood: "Williamsburg",
          priceCents: 0,
          tags: ["art_type:photography"],
        },
      },
    }, ntwrkConn.token!.access_token));
    expect(submitRes.submitted).toBe(true);
    expect(submitRes.next_step).toContain("confirm it by direct text");

    const ntwrkMemberId = await memberIdOf(phone, "ntwrk");
    const savedEntityTags = await sql<{ tag_id: string }[]>`
      select tag_id from network.entity_tags
      where app_id = 'ntwrk' and member_id = ${ntwrkMemberId} and entity_type = 'member'
      order by tag_id
    `;
    expect(savedEntityTags.map(r => r.tag_id)).toEqual(["art_type:photography", "interest:board_games"]);

    const draftListings = await sql<{ ref: string; status: string; title: string }[]>`
      select ref, status, title from network.exchange_items
      where app_id = 'ntwrk' and member_id = ${ntwrkMemberId}
    `;
    expect(draftListings).toHaveLength(1);
    expect(draftListings[0]).toMatchObject({ status: "draft", title: "Vintage steel bike" });

    // Finding #1: MCP resume_looking_for CANNOT publish a draft EX- listing to active
    const tryPublishDraft = toolData(await rpc(st, "ntwrk", "/mcp", "tools/call", {
      name: "resume_looking_for",
      arguments: { ref: draftListings[0]!.ref },
    }, ntwrkConn.token!.access_token));
    expect(tryPublishDraft.changed).toBe(false);
    const stillDraft = await sql<{ status: string }[]>`
      select status from network.exchange_items where ref = ${draftListings[0]!.ref}
    `;
    expect(stillDraft).toEqual([{ status: "draft" }]);

    // Finding #12: friendship host rejects listing draft argument on submit_profile
    const friendshipConn = await connectMcp(st, "friendship", phone, { browser, scope: "membership:read profile:write profile:read" });
    const friendshipListingRes = await rpc(st, "friendship", "/mcp", "tools/call", {
      name: "submit_profile",
      arguments: {
        about: "Based in Williamsburg, into board games and weekend photography walks.",
        listing: {
          side: "offering",
          category: "items",
          mode: "free",
          title: "Free board game",
          summary: "Catan box set in Williamsburg.",
        },
      },
    }, friendshipConn.token!.access_token);
    expect(friendshipListingRes.body?.result?.isError).toBe(true);

    // Persist public tags + exchangeEnabled via /api/me/domains and inject an agent_private tag to prove read_profile filters it
    const savePrefs = await st.site("ntwrk", "/api/me/domains", {
      browser,
      json: {
        exchangeEnabled: true,
        tags: ["art_type:photography", "interest:board_games"],
      },
    });
    expect(savePrefs.status).toBe(200);
    await sql`
      update platform.memberships
      set profile = profile || jsonb_build_object(
        'tags',
        jsonb_build_array(
          jsonb_build_object('tagId', 'interest:books', 'privacyScope', 'matchable'),
          jsonb_build_object('tagId', 'health:sober', 'privacyScope', 'agent_private')
        )
      )
      where app_id = 'ntwrk' and member_id = ${ntwrkMemberId}
    `;

    // read_profile returns non-private tags, work_modes, and exchange_enabled (never agent_private)
    const readProf = toolData(await rpc(st, "ntwrk", "/mcp", "tools/call", {
      name: "read_profile",
      arguments: {},
    }, ntwrkConn.token!.access_token));
    expect(readProf.profile).toMatchObject({
      work_modes: { gigsSeeking: true, cofounderOpen: true },
      exchange_enabled: true,
    });
    expect(readProf.profile.tags).toEqual(expect.arrayContaining(["interest:books", "art_type:photography", "interest:board_games"]));
    expect(readProf.profile.tags).not.toContain("health:sober");

    // get_context surfaces work_modes and exchange_enabled
    const ctx = toolData(await rpc(st, "ntwrk", "/mcp", "tools/call", {
      name: "get_context",
      arguments: {},
    }, ntwrkConn.token!.access_token));
    expect(ctx.work_modes).toMatchObject({ gigsSeeking: true, cofounderOpen: true });
    expect(ctx.exchange_enabled).toBe(true);

    // Seed a shown external rec so legitimate feedback persists, while arbitrary unshown recId cannot quarantine (Finding #6)
    await sql`
      insert into network.external_rec_feedback (app_id, member_id, rec_id, provider, domain, city, tags, action)
      values ('ntwrk', ${ntwrkMemberId}, 'sim:nyc:friendship:1', 'simulated', 'friendship', 'nyc', '{}', 'shown')
    `;
    const unshownReport = toolData(await rpc(st, "ntwrk", "/mcp", "tools/call", {
      name: "get_updates",
      arguments: {
        feedback: { recId: "unshown-arbitrary-rec-999", action: "reported_scam" },
      },
    }, ntwrkConn.token!.access_token));
    expect(Array.isArray(unshownReport.updates)).toBe(true);
    const badQuarantine = await sql`
      select key from platform.external_rec_quarantine where key = 'unshown-arbitrary-rec-999'
    `;
    expect(badQuarantine).toHaveLength(0);

    // get_updates forwards external rec feedback for shown recs and persists to network.external_rec_feedback
    const upd = toolData(await rpc(st, "ntwrk", "/mcp", "tools/call", {
      name: "get_updates",
      arguments: {
        feedback: { recId: "sim:nyc:friendship:1", action: "liked" },
      },
    }, ntwrkConn.token!.access_token));
    expect(Array.isArray(upd.updates)).toBe(true);
    const fbRows = await sql<{ rec_id: string; action: string }[]>`
      select rec_id, action from network.external_rec_feedback
      where app_id = 'ntwrk' and member_id = ${ntwrkMemberId} and action <> 'shown'
    `;
    expect(fbRows).toEqual([{ rec_id: "sim:nyc:friendship:1", action: "liked" }]);
  }, T);
});
