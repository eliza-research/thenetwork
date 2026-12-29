import { afterAll, describe, expect, test } from "vitest";
import { canonicalRedLineEnumToken, SimClock, type AppId, type MemberId } from "@thenetwork/core";
import { extractLoveProfile, nextQuestion } from "../../engine/src/packs/love/index.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import type { SendRequest } from "../../blooio/src/types.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { isAppScopedLeaveOptOut, isGloballyStopped, leaveTarget, type ConsentLast } from "../../platform/src/consent.ts";
import { APPS } from "../../platform/src/apps.ts";
import { MemoryPeopleStore } from "../../platform/src/store.ts";
import { PgPeopleStore } from "../../platform/src/pg-store.ts";
import { BlooioAdapter, isStaticComplianceCopy } from "../service/channel.ts";
import { networkQaCommand } from "../service/member-command.ts";
import { scrubTagFromAbout } from "../service/profile-about-scrub.ts";
import { formatRedLineLabel, savedProfileText } from "../service/profile-read.ts";
import { NetworkService, formatWaitlistLaunchBit, isPreJoinPriceQuestion, parseMemberTagCommand } from "../service/service.ts";
import { extractRedLineTags } from "../src/classify.ts";
import { copy as ntwrkCopy } from "../src/copy.ts";

describe("local QA unit regressions", () => {
  test("scrubTagFromAbout removes positive interest mentions while preserving negations, aversions, constraints, compound words, and meaningful prose", () => {
    expect(
      scrubTagFromAbout(
        "Love 35mm indie movies, specialty coffee, and late-night food walks in Lower Manhattan.\nI live in SoHo / NoHo.\nMy zip is 10012.",
        "interest:coffee",
      ),
    ).toBe(
      "Love 35mm indie movies and late-night food walks in Lower Manhattan.\nI live in SoHo / NoHo.\nMy zip is 10012.",
    );

    // Leading, trailing, 2-item positive lists, curated aliases
    expect(scrubTagFromAbout("Specialty coffee, 35mm indie movies, and hiking.", "interest:coffee")).toBe(
      "35mm indie movies and hiking.",
    );
    expect(scrubTagFromAbout("Indie movies, hiking, and pour over.", "interest:coffee")).toBe(
      "Indie movies, hiking.",
    );
    expect(scrubTagFromAbout("Indie movies and coffee.", "interest:coffee")).toBe("Indie movies.");
    expect(scrubTagFromAbout("Coffee and indie movies.", "interest:coffee")).toBe("Indie movies.");

    // Standalone POSITIVE interest sentences are removed
    expect(scrubTagFromAbout("I love specialty coffee. Also into hiking.", "interest:coffee")).toBe("Also into hiking.");
    expect(scrubTagFromAbout("I'm super into pour over! Into running.", "interest:coffee")).toBe("Into running.");

    // Negative preferences, aversions, boundaries, and medical/dietary constraints MUST BE PRESERVED
    expect(scrubTagFromAbout("I don't drink coffee. Into running.", "interest:coffee")).toBe(
      "I don't drink coffee. Into running.",
    );
    expect(scrubTagFromAbout("Not into coffee.", "interest:coffee")).toBe("Not into coffee.");
    expect(scrubTagFromAbout("I'm not into coffee anymore.", "interest:coffee")).toBe("I'm not into coffee anymore.");
    expect(scrubTagFromAbout("No coffee dates, prefer walks or tea.", "interest:coffee")).toBe(
      "No coffee dates, prefer walks or tea.",
    );
    expect(scrubTagFromAbout("I don't drink coffee or alcohol.", "interest:coffee")).toBe(
      "I don't drink coffee or alcohol.",
    );
    expect(scrubTagFromAbout("Allergic to coffee and peanuts.", "interest:coffee")).toBe(
      "Allergic to coffee and peanuts.",
    );
    expect(scrubTagFromAbout("Prefer tea over coffee.", "interest:coffee")).toBe("Prefer tea over coffee.");
    expect(scrubTagFromAbout("Tea over coffee.", "interest:coffee")).toBe("Tea over coffee.");
    expect(scrubTagFromAbout("Coffee and tea keep me up at night.", "interest:coffee")).toBe(
      "Coffee and tea keep me up at night.",
    );
    expect(scrubTagFromAbout("I love indie movies, but I don't drink coffee.", "interest:coffee")).toBe(
      "I love indie movies, but I don't drink coffee.",
    );
    expect(scrubTagFromAbout("Love indie movies (no coffee dates).", "interest:coffee")).toBe(
      "Love indie movies (no coffee dates).",
    );

    // Mixed positive + unrelated negative constraint: remove positive interest, keep unrelated constraint
    expect(
      scrubTagFromAbout("Love 35mm indie movies, specialty coffee, and hiking — no noisy bars.", "interest:coffee"),
    ).toBe("Love 35mm indie movies and hiking — no noisy bars.");
    expect(
      scrubTagFromAbout("Love 35mm indie movies, specialty coffee, and hiking (no smoking).", "interest:coffee"),
    ).toBe("Love 35mm indie movies and hiking (no smoking).");
    expect(
      scrubTagFromAbout("I love indie movies and specialty coffee, but I don't drink alcohol.", "interest:coffee"),
    ).toBe("I love indie movies, but I don't drink alcohol.");
    expect(
      scrubTagFromAbout("Love 35mm movies, specialty coffee, and hiking. No coffee after 3pm.", "interest:coffee"),
    ).toBe("Love 35mm movies and hiking. No coffee after 3pm.");

    // Positive social-activity prepositions vs coupled/ambiguous/biographical prose
    expect(scrubTagFromAbout("Talk about movies over coffee or tea.", "interest:coffee")).toBe(
      "Talk about movies over tea.",
    );
    expect(scrubTagFromAbout("Talk about movies over coffee.", "interest:coffee")).toBe("Talk about movies.");
    expect(scrubTagFromAbout("I love coffee, but not after 2pm.", "interest:coffee")).toBe(
      "I love coffee, but not after 2pm.",
    );
    expect(scrubTagFromAbout("I work at a coffee roaster in Brooklyn.", "interest:coffee")).toBe(
      "I work at a coffee roaster in Brooklyn.",
    );
    expect(scrubTagFromAbout("I used to love coffee and jazz, now I only drink tea.", "interest:coffee")).toBe(
      "I used to love coffee and jazz, now I only drink tea.",
    );
    expect(scrubTagFromAbout("If I have coffee, I get jittery.", "interest:coffee")).toBe(
      "If I have coffee, I get jittery.",
    );
    expect(scrubTagFromAbout("I drank coffee and went for a run.", "interest:coffee")).toBe(
      "I drank coffee and went for a run.",
    );

    // Compound modifiers (suffix & prefix hyphens) & unrelated text stay untouched
    expect(scrubTagFromAbout("Love coffee-table books and hiking.", "interest:coffee")).toBe(
      "Love coffee-table books and hiking.",
    );
    expect(scrubTagFromAbout("Looking for non-coffee hangouts and walks.", "interest:coffee")).toBe(
      "Looking for non-coffee hangouts and walks.",
    );
    expect(scrubTagFromAbout("Looking for 35mm film nights and bouldering.", "interest:coffee")).toBe(
      "Looking for 35mm film nights and bouldering.",
    );

    // Reviewer regressions: curly apostrophes in negations, words ending in "and"/"or" ("Portland", "editor"),
    // and non-Latin Unicode content ("陶芸").
    expect(scrubTagFromAbout("I don\u2019t like tea or coffee.", "interest:coffee")).toBe(
      "I don\u2019t like tea or coffee.",
    );
    expect(scrubTagFromAbout("I don\u2018t drink coffee or espresso.", "interest:coffee")).toBe(
      "I don\u2018t drink coffee or espresso.",
    );
    expect(scrubTagFromAbout("I love coffee and hiking in Portland.", "interest:coffee")).toBe(
      "I love hiking in Portland.",
    );
    expect(scrubTagFromAbout("I love coffee and being a film editor.", "interest:coffee")).toBe(
      "I love being a film editor.",
    );
    expect(scrubTagFromAbout("Coffee and 陶芸.", "interest:coffee")).toBe("陶芸.");
    expect(scrubTagFromAbout("陶芸 and coffee.", "interest:coffee")).toBe("陶芸.");
  });

  test("parseMemberTagCommand handles polite profile removal with anaphoric follow-up while rejecting prose/questions", () => {
    expect(parseMemberTagCommand("Please remove coffee from my profile; I'm not into it anymore.")).toEqual({
      kind: "natural",
      add: [],
      remove: ["coffee"],
    });
    expect(parseMemberTagCommand("Please take coffee off my profile")).toEqual({
      kind: "natural",
      add: [],
      remove: ["coffee"],
    });
    expect(parseMemberTagCommand("Can you drop climbing from my bio")).toEqual({
      kind: "natural",
      add: [],
      remove: ["climbing"],
    });
    expect(parseMemberTagCommand("I'm not into it anymore.")).toBeUndefined();
    expect(parseMemberTagCommand("Are you into climbing?")).toBeUndefined();
    expect(parseMemberTagCommand("stopped by the coffee shop on my way home")).toBeUndefined();
  });

  test("networkQaCommand matches bare vouch/invite questions without hijacking unrelated add questions", () => {
    expect(networkQaCommand("How do I vouch?")).toEqual({ kind: "invite_vouch" });
    expect(networkQaCommand("How can I vouch?")).toEqual({ kind: "invite_vouch" });
    expect(networkQaCommand("Can I vouch?")).toEqual({ kind: "invite_vouch" });
    expect(networkQaCommand("How do I invite?")).toEqual({ kind: "invite_vouch" });
    expect(networkQaCommand("Can I invite?")).toEqual({ kind: "invite_vouch" });
    expect(networkQaCommand("How do I add a tag?")).toBeUndefined();
  });

  test("slop.date onboarding parses 'No smoking; longer-term.' into smoker dealbreaker and long_term goal without re-asking goal", () => {
    const profile = extractLoveProfile([
      { text: "I'm 34, nonbinary, looking for women and nonbinary people 30-40 within 10 miles of 10012, into live music." },
      { text: "yes", asked: "transOpenness" },
      { text: "neither", asked: "shownTo" },
      { text: "No smoking; longer-term.", asked: "dealbreakers" },
    ]);
    expect(profile.dealbreakers.map(d => d.value)).toContain("smoker");
    expect(profile.goal?.value).toBe("long_term");
    expect(nextQuestion(profile)?.reason).not.toBe("love_goal");
  });

  test("MemoryPeopleStore.listMemberDomains withholds friendship fallback for waitlist-only London/Seattle members but preserves it for genuine legacy 0-row NYC accounts", async () => {
    const store = new MemoryPeopleStore();
    const now = Date.UTC(2026, 11, 22, 20, 0, 0);
    const london = await store.createPerson({ id: "person-london", e164: "+14155551101", method: "inbound_message", lowestAge: 33, at: now });
    await store.putMembership({
      app: "ntwrk",
      personId: london.id,
      memberId: "ntwrk_london",
      state: "active",
      review: null,
      firstName: "Riley",
      profile: { waitlistCity: "London, UK" },
      joinedAt: now,
      leftAt: null,
    });
    const seattle = await store.createPerson({ id: "person-seattle", e164: "+14155551102", method: "inbound_message", lowestAge: 31, at: now });
    await store.putMembership({
      app: "ntwrk",
      personId: seattle.id,
      memberId: "ntwrk_seattle",
      state: "active",
      review: null,
      firstName: "Avery",
      profile: { waitlistCity: "Seattle" },
      joinedAt: now,
      leftAt: null,
    });
    const nyc = await store.createPerson({ id: "person-nyc", e164: "+14155551103", method: "inbound_message", lowestAge: 30, at: now });
    await store.putMembership({
      app: "ntwrk",
      personId: nyc.id,
      memberId: "ntwrk_nyc",
      state: "active",
      review: null,
      firstName: "Jordan",
      profile: { homeCity: "nyc" },
      joinedAt: now,
      leftAt: null,
    });

    expect(await store.listMemberDomains(london.id)).toEqual([]);
    expect(await store.listMemberDomains(seattle.id)).toEqual([]);
    expect(await store.listMemberDomains(nyc.id)).toMatchObject([
      { domain: "friendship", enabled: true, source: "membership_fallback" },
    ]);
  });

  test("formatWaitlistLaunchBit truthfully reports none, partial, and all-live cities without overstating", () => {
    const none = formatWaitlistLaunchBit([]);
    expect(none).toContain("building pools quietly");
    expect(none).not.toContain("live matching is currently in");

    const one = formatWaitlistLaunchBit(["nyc"]);
    expect(one).toContain("live matching is currently in NYC");
    expect(one).toContain("build pools quietly in our other launch cities");
    expect(one).not.toContain("(");
    expect(one).not.toContain(")");
    expect(one).not.toContain("SF/Bay Area");
    expect(one).not.toContain("Miami");

    const two = formatWaitlistLaunchBit(["nyc", "sf"]);
    expect(two).toContain("live matching is currently in SF/Bay Area and NYC");
    expect(two).toContain("other launch cities");
    expect(two).not.toContain("(");
    expect(two).not.toContain(")");
    expect(two).not.toContain("Chicago");

    const all = formatWaitlistLaunchBit(["sf", "nyc", "la", "chicago", "miami"]);
    expect(all).toBe("live matching is currently in SF/Bay Area, NYC, LA, Chicago, and Miami");
    expect(all).not.toContain("building pools quietly");
  });

  test("isPreJoinPriceQuestion ignores hyphenated *-free compounds and multi-sentence drafts while matching genuine pricing questions", () => {
    for (const draft of [
      "I prefer alcohol-free hangouts.",
      "Looking for smoke-free, gluten-free, drama-free, kid-free, pet-free, sugar-free, caffeine-free hangs.",
      "I'm usually free weekends for climbing or coffee.",
      "I'm Alex, based in Brooklyn, looking for friends and professional connections. I'm into indie films, building software and specialty coffee. I appreciate reliable, genuine people and prefer alcohol-free hangouts. Not interested in flaky people or pushy crypto bros.",
    ]) {
      expect(isPreJoinPriceQuestion(draft), draft).toBe(false);
    }
    for (const q of ["is it free?", "free?", "how much does it cost?", "pricing", "do I have to pay?", "is there a subscription?"]) {
      expect(isPreJoinPriceQuestion(q), q).toBe(true);
    }
  });

  test("extractRedLineTags never flags non-alcoholic drinks as non_drinker and formatRedLineLabel humanizes all enum tokens", () => {
    for (const nonAlcohol of [
      "I don't drink coffee anymore.",
      "I don't drink tea or matcha.",
      "I never drink soda or energy drinks.",
      "I don't drink milk or caffeine.",
      "I don't drink juice.",
    ]) {
      expect(extractRedLineTags(nonAlcohol), nonAlcohol).not.toContain("non_drinker");
    }
    expect(extractRedLineTags("I don't drink anymore.")).toContain("non_drinker");
    expect(extractRedLineTags("I don't drink alcohol.")).toContain("non_drinker");
    expect(extractRedLineTags("I don't drink coffee or alcohol.")).toContain("non_drinker");

    expect(formatRedLineLabel("non_drinker")).toBe("no alcohol");
    expect(formatRedLineLabel("strict_sober")).toBe("alcohol-free");
    expect(formatRedLineLabel("severe_allergen")).toBe("severe allergy");
    expect(formatRedLineLabel("gluten_free")).toBe("gluten-free");
    expect(formatRedLineLabel("smoke_free")).toBe("smoke-free");
    expect(formatRedLineLabel("low_noise")).toBe("quiet spots");
    expect(formatRedLineLabel("daytime_only")).toBe("daytime only");
    expect(formatRedLineLabel("wheelchair")).toBe("wheelchair accessible");
    expect(formatRedLineLabel("no alcohol venues")).toBe("no alcohol venues");

    // Canonical boundary token recognizer matches ONLY closed-set boundary enum tokens,
    // NEVER availability_pattern summaries, facts, free-text prose, or canary-bearing values.
    for (const [facet, expected] of [
      [{ kind: "boundary", value: "strict_sober" }, "strict_sober"],
      [{ kind: "boundary", value: "redline:strict_sober" }, "strict_sober"],
      [{ kind: "boundary", value: "halal" }, "halal"],
      [{ kind: "boundary", value: "kosher" }, "kosher"],
      [{ kind: "boundary", value: "wheelchair" }, "wheelchair"],
      [{ kind: "boundary", value: "wheelchair_accessible" }, "wheelchair_accessible"],
      [{ kind: "boundary", value: "severe_allergen" }, "severe_allergen"],
      [{ kind: "boundary", value: "vegetarian" }, "vegetarian"],
    ] as const) {
      expect(canonicalRedLineEnumToken(facet), JSON.stringify(facet)).toBe(expected);
    }
    for (const nonCanonical of [
      { kind: "availability_pattern", value: "Availability saved (morning:Mon); Quiet hours 22:00 to 07:00" },
      { kind: "availability_pattern", value: "Availability saved (evening:Tue, morning:Sat)" },
      { kind: "availability_pattern", value: "Quiet hours 22:00 to 07:00" },
      { kind: "availability_pattern", value: "free Tuesday evenings after therapy" },
      { kind: "boundary", value: "quietly interviewing at AcmeCorp" },
      { kind: "boundary", value: "secret orchid club" },
      { kind: "boundary", value: "strict_sober (ref QX-4821-ORCHID)" },
      { kind: "boundary", value: "attending AA meetings in Park Slope" },
      { kind: "fact", value: "strict_sober" },
      { kind: "fact", value: "halal" },
      { kind: "fact", value: "sober" },
    ]) {
      expect(canonicalRedLineEnumToken(nonCanonical), JSON.stringify(nonCanonical)).toBeUndefined();
    }

    // isStaticComplianceCopy MUST be strictly scoped to the row's own app (never match another app's templates).
    expect(isStaticComplianceCopy(APPS.ntwrk, APPS.ntwrk.brand.help)).toBe(true);
    expect(isStaticComplianceCopy(APPS.ntwrk, APPS.ntwrk.brand.stop)).toBe(true);
    expect(isStaticComplianceCopy(APPS.ntwrk, ntwrkCopy.stopWelcomeBackPaused)).toBe(true);
    expect(isStaticComplianceCopy(APPS.friendship, APPS.friendship.brand.help)).toBe(true);
    expect(isStaticComplianceCopy(APPS.ntwrk, APPS.friendship.brand.help)).toBe(false);
    expect(isStaticComplianceCopy(APPS.ntwrk, APPS.love.brand.help)).toBe(false);
    expect(isStaticComplianceCopy(APPS.ntwrk, APPS.career.brand.help)).toBe(false);
    expect(isStaticComplianceCopy(APPS.friendship, APPS.ntwrk.brand.help)).toBe(false);
    expect(isStaticComplianceCopy(APPS.love, APPS.career.brand.leftHint)).toBe(false);

    // savedProfileText omits redundant "strict sober" from Tags: when Red lines: alcohol-free is shown,
    // while keeping strict sober in Tags: when no Red lines: line is shown.
    const now = Date.UTC(2026, 11, 22, 20, 0, 0);
    const baseMembership = {
      app: "ntwrk" as const,
      personId: "p-rl",
      memberId: "m-rl",
      state: "active" as const,
      review: null,
      firstName: "Alex",
      profile: { homeCity: "nyc" },
      joinedAt: now,
      leftAt: null,
    };
    const withRedLine = savedProfileText(APPS.ntwrk, baseMembership, 31, {
      entityTags: ["specialty coffee", "strict sober", "severe food allergy"],
      redLines: ["strict_sober", "severe_allergen"],
    });
    expect(withRedLine).toContain("Tags: specialty coffee");
    expect(withRedLine).not.toMatch(/Tags:[^\n]*strict sober/i);
    expect(withRedLine).not.toMatch(/Tags:[^\n]*severe food allergy/i);
    expect(withRedLine).toContain("Red lines: alcohol-free, severe allergy");

    const withoutRedLine = savedProfileText(APPS.ntwrk, baseMembership, 31, {
      entityTags: ["specialty coffee", "strict sober"],
    });
    expect(withoutRedLine).toContain("Tags: specialty coffee, strict sober");
    expect(withoutRedLine).not.toContain("Red lines:");

    // Normie HELP & leaveTarget checks
    expect(APPS.friendship.brand.help).toContain('"leave friends"');
    expect(APPS.ntwrk.brand.help).toContain('"leave network"');
    expect(APPS.love.brand.help).toContain('"leave dating"');
    expect(APPS.career.brand.help).toContain('"leave work"');
    expect(APPS.friendship.brand.help).not.toContain("friends.help");
    expect(APPS.ntwrk.brand.help).not.toContain("leave ntwrk.party");
    expect(leaveTarget("leave dating")).toBe("love");
    expect(leaveTarget("leave work")).toBe("career");
    expect(leaveTarget("leave friends")).toBe("friendship");
    expect(leaveTarget("leave network")).toBe("ntwrk");
    // "stop dating" pauses the lane rather than triggering destructive app-leave
    expect(leaveTarget("stop dating")).toBeUndefined();
  });

  test("isGloballyStopped and isAppScopedLeaveOptOut cleanly distinguish app-scoped leave from global STOP", () => {
    const appLeaveOnly: ConsentLast = {
      app: { e164: "+14155550001", app: "friendship", state: "opted_out", source: "leave", at: 200 },
    };
    expect(isGloballyStopped(appLeaveOnly)).toBe(false);
    expect(isAppScopedLeaveOptOut(appLeaveOnly)).toBe(true);

    const globalStopOnly: ConsentLast = {
      app: { e164: "+14155550001", app: "friendship", state: "opted_in", source: "inbound_message", at: 100 },
      global: { e164: "+14155550001", app: null, state: "opted_out", source: "keyword:stop", at: 200 },
    };
    expect(isGloballyStopped(globalStopOnly)).toBe(true);
    expect(isAppScopedLeaveOptOut(globalStopOnly)).toBe(false);

    // Global STOP followed by app-scoped leave stays globally stopped (never weakens global STOP fence).
    const stopThenLeave: ConsentLast = {
      app: { e164: "+14155550001", app: "friendship", state: "opted_out", source: "leave", at: 300 },
      global: { e164: "+14155550001", app: null, state: "opted_out", source: "keyword:stop", at: 200 },
    };
    expect(isGloballyStopped(stopThenLeave)).toBe(true);
    expect(isAppScopedLeaveOptOut(stopThenLeave)).toBe(false);

    // Underage join_declined opt-out is NOT an app-scoped leave.
    const underAgeOptOut: ConsentLast = {
      app: { e164: "+14155550001", app: "friendship", state: "opted_out", source: "join_declined", at: 200 },
    };
    expect(isGloballyStopped(underAgeOptOut)).toBe(false);
    expect(isAppScopedLeaveOptOut(underAgeOptOut)).toBe(false);

    // Global STOP superseded by a strictly newer app opt-in is no longer globally stopped.
    const resumedAfterStop: ConsentLast = {
      app: { e164: "+14155550001", app: "friendship", state: "opted_in", source: "keyword:start", at: 300 },
      global: { e164: "+14155550001", app: null, state: "opted_out", source: "keyword:stop", at: 200 },
    };
    expect(isGloballyStopped(resumedAfterStop)).toBe(false);
    expect(isAppScopedLeaveOptOut(resumedAfterStop)).toBe(false);
  });
});

describe.skipIf(!pgAvailable)("local QA Postgres end-to-end regressions", () => {
  const urls: string[] = [];

  afterAll(async () => {
    for (const u of urls) await dropDb(u);
  });

  async function createWebhookHarness(
    name: string,
    opts: {
      vouchingMode?: "off" | "soft_priority_vouch";
      useRealBlooioQueue?: boolean;
      matchingEnabled?: boolean;
    } = {},
  ) {
    const url = await migratedDb(name);
    urls.push(url);
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 11, 22, 20, 0, 0));
    const secret = "qa-local-webhook-secret-32-bytes!";
    const sent: Array<{ app: AppId; to: string; body: string; kind?: string }> = [];
    const adapters = new Map<AppId, BlooioAdapter>();

    const service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      webhookSecret: secret,
      webhookSecrets: { ntwrk: secret, friendship: secret, love: secret, career: secret },
      notify: false,
      env: {
        PLATFORM_ENV: "dev",
        NETWORK_ALLOW_MINORS: "0",
        ...(opts.vouchingMode ? { NETWORK_VOUCHING_MODE: opts.vouchingMode } : {}),
      },
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: Boolean(opts.matchingEnabled) },
        { id: "friendship:nyc", matchingEnabled: Boolean(opts.matchingEnabled) },
        { id: "career:nyc", matchingEnabled: Boolean(opts.matchingEnabled) },
        { id: "love:nyc", matchingEnabled: Boolean(opts.matchingEnabled) },
      ],
      adapter: (_net, rt) => {
        const app = rt.app.id;
        const existing = adapters.get(app);
        if (existing) return existing;
        const adapter = new BlooioAdapter({
          app,
          from: "+18087881821",
          clock,
          log: () => {},
          provider: {
            kind: "sim",
            send: async (req: SendRequest) => {
              sent.push({ app, to: req.to, body: req.text, kind: req.context?.kind });
              return { providerMessageId: `sim:${req.idempotencyKey}`, status: "sent" };
            },
          },
        });
        adapters.set(app, adapter);
        return adapter;
      },
    });
    await service.start();

    const drainAll = async () => {
      for (const adapter of adapters.values()) await adapter.queue.drain();
    };

    let seq = 0;
    const sendSms = async (from: string, text: string, opts?: { app?: AppId }) => {
      clock.advance(5_000);
      const before = sent.length;
      const id = `qa_${name}_${++seq}`;
      const raw = JSON.stringify({
        id: `evt_${id}`,
        type: "message.received",
        api_version: "2026-10-01",
        created_at: clock.now(),
        organization_id: "org_qa_local",
        data: { message_id: id, sender: from, chat_id: from, text, protocol: "imessage" },
      });
      const path = opts?.app ? `/webhooks/blooio/${opts.app}` : "/webhooks/blooio";
      const res = await service.fetch(
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-blooio-signature": signBlooioPayload(secret, raw, Math.floor(clock.now() / 1000)),
          },
          body: raw,
        }),
      );
      expect(res.status).toBe(200);
      const json = (await res.json()) as { result: string };
      await drainAll();
      const replies = sent.slice(before).filter(m => m.to === from).map(m => m.body);
      return { result: json.result, replies };
    };

    const close = async () => {
      await service.close();
      await sql.close();
    };

    return { sql, clock, service, sent, sendSms, drainAll, close };
  }

  test("Seattle and London waitlist members get truthful paused copy, no bogus Friendship lane (PG), waitlist how-it-works, and vouch Q&A reply", async () => {
    const h = await createWebhookHarness("qa_waitlist", { matchingEnabled: false });
    try {
      const store = new PgPeopleStore(h.sql);

      // 1. Synthetic Avery (Seattle)
      const averyPhone = "+14155556108";
      await h.sendSms(averyPhone, "join network");
      const joinedAvery = await h.sendSms(averyPhone, "Avery, 1994, Seattle");
      expect(joinedAvery.replies.join("\n")).toContain("Seattle");
      expect(joinedAvery.replies.join("\n")).not.toContain("live matching is currently in");
      expect(joinedAvery.replies.join("\n")).toContain("building pools quietly");

      const averyPerson = (await h.service.accounts.personFor(averyPhone))!;
      const averyDomains = await store.listMemberDomains(averyPerson.id);
      expect(averyDomains.filter(d => d.enabled)).toEqual([]);
      expect(averyDomains.every(d => d.source === "waitlist_city")).toBe(true);

      const averyProfile = await h.sendSms(averyPhone, "SHOW MY NETWORK PROFILE");
      expect(averyProfile.replies.join("\n")).toContain("Seattle (waitlist)");
      expect(averyProfile.replies.join("\n")).not.toContain("Active lanes: Friendship");

      const averyHow = await h.sendSms(averyPhone, "How does this work?");
      expect(averyHow.replies.join("\n")).toContain("waitlist for Seattle");
      expect(averyHow.replies.join("\n")).not.toContain("look in the background");

      const averyVouch = await h.sendSms(averyPhone, "How do I vouch?");
      expect(averyVouch.result).toBe("handled");
      expect(averyVouch.replies.length).toBe(1);
      expect(averyVouch.replies[0]).toMatch(/vouch|ntwrk\.party/i);

      // 2. Synthetic Riley (London, UK)
      const rileyPhone = "+14155556418";
      await h.sendSms(rileyPhone, "join network");
      const joinedRiley = await h.sendSms(rileyPhone, "Riley, 1992, London, UK");
      expect(joinedRiley.replies.join("\n")).toContain("London, UK");

      const rileyPerson = (await h.service.accounts.personFor(rileyPhone))!;
      const rileyDomains = await store.listMemberDomains(rileyPerson.id);
      expect(rileyDomains.filter(d => d.enabled)).toEqual([]);
      expect(rileyDomains.every(d => d.source === "waitlist_city")).toBe(true);

      const rileyProfile = await h.sendSms(rileyPhone, "SHOW MY NETWORK PROFILE");
      expect(rileyProfile.replies.join("\n")).toContain("London, UK (waitlist)");
      expect(rileyProfile.replies.join("\n")).not.toContain("Active lanes: Friendship");

      // 2b. Legacy pre-fix waitlist row with 0 member_domains rows also withholds friendship fallback
      const legacyWaitlistPhone = "+14155556419";
      const legacyWaitlist = await h.service.accounts.createPerson(legacyWaitlistPhone, "inbound_message", 32);
      await store.putMembership({
        app: "ntwrk",
        personId: legacyWaitlist.id,
        memberId: "ntwrk_legacy_waitlist",
        state: "active",
        review: null,
        firstName: "LegacyWaitlist",
        profile: { waitlistCity: "London, UK" },
        joinedAt: h.clock.now(),
        leftAt: null,
      });
      expect(await store.listMemberDomains(legacyWaitlist.id)).toEqual([]);

      // 3. Fresh eligible NYC pre-selection (before picking a lane): NO Friendship fallback!
      const nycPrePhone = "+14155555920";
      await h.sendSms(nycPrePhone, "join network");
      await h.sendSms(nycPrePhone, "Jordan, 1993, 10012");
      const nycPrePerson = (await h.service.accounts.personFor(nycPrePhone))!;
      const nycPreRows = await store.listMemberDomains(nycPrePerson.id);
      expect(nycPreRows.filter(d => d.enabled)).toEqual([]);
      expect(nycPreRows.every(d => d.source === "looking_for_pending")).toBe(true);
      expect((await h.service.accounts.memberDomains(nycPrePerson.id, nycPrePhone)).enabledDomains).toEqual([]);
      const jordanProfile = await h.sendSms(nycPrePhone, "SHOW MY NETWORK PROFILE");
      expect(jordanProfile.replies.join("\n")).not.toContain("Active lanes: Friendship");

      // Picking ONLY "work" after pre-selection enables career only (never backfills friendship!)
      await h.sendSms(nycPrePhone, "work");
      expect((await h.service.accounts.memberDomains(nycPrePerson.id, nycPrePhone)).enabledDomains).toEqual(["career"]);
      expect(await store.getMembership(nycPrePerson.id, "friendship")).toBeUndefined();

      // 4. Fresh eligible NYC explicit "Skip": NO Friendship fallback, and later "enable work" enables career only!
      const skipPhone = "+14155555921";
      await h.sendSms(skipPhone, "join network");
      await h.sendSms(skipPhone, "Daniel, 1968, 10012");
      const skipped = await h.sendSms(skipPhone, "Skip");
      expect(skipped.replies.join("\n")).toContain("no lane turned on yet");
      const skipPerson = (await h.service.accounts.personFor(skipPhone))!;
      const skipRows = await store.listMemberDomains(skipPerson.id);
      expect(skipRows.filter(d => d.enabled)).toEqual([]);
      expect(skipRows.every(d => d.source === "looking_for_skip")).toBe(true);
      expect((await h.service.accounts.memberDomains(skipPerson.id, skipPhone)).enabledDomains).toEqual([]);
      const danielProfile = await h.sendSms(skipPhone, "SHOW MY NETWORK PROFILE");
      expect(danielProfile.replies.join("\n")).not.toContain("Active lanes: Friendship");

      await h.sendSms(skipPhone, "enable work");
      expect((await h.service.accounts.memberDomains(skipPerson.id, skipPhone)).enabledDomains).toEqual(["career"]);
      expect(await store.getMembership(skipPerson.id, "friendship")).toBeUndefined();

      // 5. Genuine legacy pre-migration NYC ntwrk account (raw membership with 0 member_domains rows)
      //    still preserves `membership_fallback` -> friendship.
      const legacyNycPhone = "+14155555922";
      const legacyNyc = await h.service.accounts.createPerson(legacyNycPhone, "inbound_message", 33);
      await store.putMembership({
        app: "ntwrk",
        personId: legacyNyc.id,
        memberId: "ntwrk_legacy_nyc",
        state: "active",
        review: null,
        firstName: "LegacyNyc",
        profile: { homeCity: "nyc" },
        joinedAt: h.clock.now(),
        leftAt: null,
      });
      expect(await store.listMemberDomains(legacyNyc.id)).toMatchObject([
        { domain: "friendship", enabled: true, source: "membership_fallback" },
      ]);
    } finally {
      await h.close();
    }
  });

  test("Taylor remove-and-show-profile journey removes coffee from both tags and saved note across active lanes", async () => {
    const h = await createWebhookHarness("qa_taylor_remove");
    try {
      const phone = "+14155557389";
      await h.sendSms(phone, "join network Love 35mm indie movies, specialty coffee, and late-night food walks in Lower Manhattan.");
      await h.sendSms(phone, "Taylor, 1994, 10012");
      await h.sendSms(phone, "friends and work");

      const before = await h.sendSms(phone, "SHOW MY NETWORK PROFILE");
      expect(before.replies.join("\n")).toContain("specialty coffee");
      expect(before.replies.join("\n").toLowerCase()).toContain("coffee");

      const removed = await h.sendSms(phone, "Please remove coffee from my profile; I'm not into it anymore.");
      expect(removed.result).toBe("member_tags");
      expect(removed.replies.join("\n")).toContain("Updated your tags: removed");
      expect(removed.replies.join("\n")).not.toContain("When are you usually free?");

      const after = await h.sendSms(phone, "SHOW MY NETWORK PROFILE");
      const afterText = after.replies.join("\n");
      expect(afterText.toLowerCase()).not.toContain("coffee");
      expect(afterText).toContain("35mm indie movies");
      expect(afterText).toContain("late-night food walks in Lower Manhattan");
      expect(afterText).toContain("SoHo / NoHo");
      expect(afterText).toContain("10012");

      // Sibling memberships (friendship, career) also have coffee scrubbed
      const person = (await h.service.accounts.personFor(phone))!;
      const ms = await h.service.people.memberships(person.id);
      for (const m of ms) {
        if (typeof m.profile.about === "string") {
          expect(m.profile.about.toLowerCase(), m.app).not.toContain("coffee");
          expect(m.profile.about, m.app).toContain("35mm indie movies");
        }
      }

      // Separate member whose saved note expresses an aversion/constraint ("I don't drink coffee.")
      // plus an explicitly added coffee tag: removing the positive interest tag removes the tag
      // while PRESERVING the aversion in SHOW MY NETWORK PROFILE and stored membership profile.about.
      const aversePhone = "+14155557390";
      await h.sendSms(aversePhone, "join network Into 35mm indie movies and hiking. I don't drink coffee.");
      await h.sendSms(aversePhone, "Sasha, 1993, 10012");
      await h.sendSms(aversePhone, "friends");
      const addedTag = await h.sendSms(aversePhone, "ADD TAG coffee");
      expect(addedTag.result).toBe("member_tags");
      const averseBefore = await h.sendSms(aversePhone, "SHOW MY NETWORK PROFILE");
      expect(averseBefore.replies.join("\n")).toContain("Tags:");
      expect(averseBefore.replies.join("\n")).toContain("specialty coffee");

      const removeAverseTag = await h.sendSms(aversePhone, "REMOVE TAG coffee");
      expect(removeAverseTag.result).toBe("member_tags");
      const averseProfile = await h.sendSms(aversePhone, "SHOW MY NETWORK PROFILE");
      const averseText = averseProfile.replies.join("\n");
      expect(averseText).toContain("I don't drink coffee.");
      expect(averseText).toContain("35mm indie movies and hiking");
      expect(averseText).not.toContain("specialty coffee");
      const sashaPerson = (await h.service.accounts.personFor(aversePhone))!;
      for (const m of await h.service.people.memberships(sashaPerson.id)) {
        if (typeof m.profile.about === "string") {
          expect(m.profile.about, m.app).toContain("I don't drink coffee.");
        }
      }
    } finally {
      await h.close();
    }
  });

  test("app-leave normie rejoin (join/turn on/rejoin friends without START, safety hold preserved, solo-app leave, unrelated yes blocked) vs global STOP hard-block + lowercase start/unstop", async () => {
    const h = await createWebhookHarness("qa_morgan_rejoin", { useRealBlooioQueue: true });
    try {
      const phone = "+14155552773";
      await h.sendSms(phone, "join friends");
      await h.sendSms(phone, "Morgan, 1990, 10012");
      const left = await h.sendSms(phone, "leave friends");
      expect(left.result).toBe("left");
      expect(left.replies.join("\n")).toContain('join friends');
      expect(left.replies.join("\n")).not.toContain("START");

      // App-scoped leave wrote ONLY an app-scoped opt-out (source='leave'), never a global STOP.
      const person = (await h.service.accounts.personFor(phone))!;
      const afterLeave = await h.service.people.lastConsent(phone, "friendship");
      expect(afterLeave.app).toMatchObject({ app: "friendship", state: "opted_out", source: "leave" });
      expect(afterLeave.global).toBeUndefined();
      expect(isAppScopedLeaveOptOut(afterLeave)).toBe(true);
      expect(isGloballyStopped(afterLeave)).toBe(false);
      expect((await h.service.people.getMembership(person.id, "friendship"))?.state).toBe("removed");

      await h.sendSms(phone, "join network");
      await h.sendSms(phone, "Morgan, 1990, 10012");
      await h.sendSms(phone, "work");
      expect(await h.service.accounts.optedIn("ntwrk", phone)).toBe(true);
      expect(await h.service.accounts.optedIn("career", phone)).toBe(true);
      expect(await h.service.accounts.optedIn("friendship", phone)).toBe(false);

      // 1. Unrelated "yes" (and non-rejoin text on friendship line) MUST NOT reactivate the left app.
      await h.sendSms(phone, "yes");
      expect(await h.service.accounts.optedIn("friendship", phone)).toBe(false);
      expect((await h.service.people.getMembership(person.id, "friendship"))?.state).toBe("removed");

      const nonRejoinOnLeftApp = await h.sendSms(phone, "hi", { app: "friendship" });
      expect(nonRejoinOnLeftApp.result).toBe("join_asked");
      expect(nonRejoinOnLeftApp.replies).toEqual([APPS.friendship.brand.leftHint]);
      expect(nonRejoinOnLeftApp.replies[0]).not.toContain("START");
      expect(nonRejoinOnLeftApp.replies[0]).toContain("join friends");
      expect(await h.service.accounts.optedIn("friendship", phone)).toBe(false);

      // 2. Plain normie "join friends" cleanly re-enables friendship with explicit consent (NO START needed!).
      const rejoined = await h.sendSms(phone, "join friends");
      expect(rejoined.result).toBe("joined");
      expect(rejoined.replies.join("\n")).toContain("Welcome back to friends, Morgan.");
      expect(rejoined.replies.join("\n")).not.toContain("START");
      expect(await h.service.accounts.optedIn("friendship", phone)).toBe(true);
      expect((await h.service.people.getMembership(person.id, "friendship"))?.state).toBe("active");
      expect((await h.service.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["friendship", "career"]);
      const rejoinConsent = await h.service.people.lastConsent(phone, "friendship");
      expect(rejoinConsent.app).toMatchObject({
        state: "opted_in",
        source: "inbound_rejoin",
        wording: APPS.friendship.consent.text,
      });

      // 3. Leave again -> plain normie "turn on friends" cleanly re-enables with explicit consent and normie copy.
      expect((await h.sendSms(phone, "leave friends")).result).toBe("left");
      expect(await h.service.accounts.optedIn("friendship", phone)).toBe(false);
      const turnedOn = await h.sendSms(phone, "turn on friends");
      expect(turnedOn.result).toBe("handled");
      expect(turnedOn.replies.join("\n")).toBe("Friendship is back on. Active lanes: Friendship, Career.");
      expect(turnedOn.replies.join("\n")).not.toContain("domains");
      expect(await h.service.accounts.optedIn("friendship", phone)).toBe(true);
      expect((await h.service.people.getMembership(person.id, "friendship"))?.state).toBe("active");

      // 4. Leave again -> plain normie "rejoin friends" cleanly re-enables too.
      expect((await h.sendSms(phone, "leave friends")).result).toBe("left");
      const rejoinedAgain = await h.sendSms(phone, "rejoin friends");
      expect(rejoinedAgain.result).toBe("joined");
      expect(await h.service.accounts.optedIn("friendship", phone)).toBe(true);

      // 5. Safety hold / quarantine MUST block app-leave rejoin ("join friends" and "turn on friends").
      expect((await h.sendSms(phone, "leave friends")).result).toBe("left");
      await h.service.accounts.recordSafetyQuarantine(person.id, "qa_safety_hold", "ntwrk");
      const heldJoin = await h.sendSms(phone, "join friends");
      expect(heldJoin.result).toBe("held");
      expect(await h.service.accounts.optedIn("friendship", phone)).toBe(false);
      const heldTurnOn = await h.sendSms(phone, "turn on friends");
      expect(heldTurnOn.replies.join("\n")).not.toContain("back on");
      expect(await h.service.accounts.optedIn("friendship", phone)).toBe(false);
      await h.service.accounts.clearSafetyQuarantine(person.id);
      expect((await h.sendSms(phone, "join friends")).result).toBe("joined");
      expect(await h.service.accounts.optedIn("friendship", phone)).toBe(true);

      // 6. Global STOP hard-blocks ALL apps and ALL normie rejoin phrases; requires lowercase start/unstop.
      const stopped = await h.sendSms(phone, "STOP");
      expect(stopped.result).toBe("handled");
      expect(stopped.replies.join("\n")).toContain("Reply start to resume");
      expect(stopped.replies.join("\n")).not.toContain("START");
      expect(await h.service.accounts.optedIn("ntwrk", phone)).toBe(false);
      expect(await h.service.accounts.optedIn("friendship", phone)).toBe(false);
      expect(isGloballyStopped(await h.service.people.lastConsent(phone, "friendship"))).toBe(true);

      for (const attempt of ["join friends", "turn on friends", "enable dating", "rejoin friends", "yes"]) {
        const res = await h.sendSms(phone, attempt);
        expect(res.replies.join("\n"), attempt).not.toContain("Welcome back");
        expect(res.replies.join("\n"), attempt).not.toContain("is back on");
        expect(res.replies.join("\n"), attempt).not.toContain("is on.");
      }
      expect(await h.service.accounts.optedIn("friendship", phone)).toBe(false);
      expect(await h.service.accounts.optedIn("ntwrk", phone)).toBe(false);

      // Lowercase "start" resumes cleanly after global STOP (with quiet-mode stopWelcomeBackPaused copy).
      const resumedLower = await h.sendSms(phone, "start");
      expect(resumedLower.result).toBe("handled");
      expect(resumedLower.replies).toEqual([ntwrkCopy.stopWelcomeBackPaused]);
      expect(await h.service.accounts.optedIn("friendship", phone) || await h.service.accounts.optedIn("ntwrk", phone)).toBe(true);

      // Lowercase "unstop" also resumes cleanly after global STOP.
      await h.sendSms(phone, "STOP");
      const resumedUnstop = await h.sendSms(phone, "unstop");
      expect(resumedUnstop.result).toBe("handled");
      expect(resumedUnstop.replies).toEqual([ntwrkCopy.stopWelcomeBackPaused]);

      // 7. Solo-app leave (user ONLY in friends, NO other active apps):
      //    non-rejoin text gets leftHint (no START); plain "join friends" / "turn on friends" re-enables cleanly.
      const soloPhone = "+14155552774";
      await h.sendSms(soloPhone, "join friends");
      await h.sendSms(soloPhone, "Alex, 1992, 10012");
      expect((await h.sendSms(soloPhone, "leave friends")).result).toBe("left");
      expect(await h.service.accounts.optedIn("friendship", soloPhone)).toBe(false);

      const soloNonRejoin = await h.sendSms(soloPhone, "hey there", { app: "friendship" });
      expect(soloNonRejoin.result).toBe("join_asked");
      expect(soloNonRejoin.replies).toEqual([APPS.friendship.brand.leftHint]);
      expect(await h.service.accounts.optedIn("friendship", soloPhone)).toBe(false);

      const soloRejoinAsk = await h.sendSms(soloPhone, "turn on friends");
      expect(soloRejoinAsk.result).toBe("join_asked");
      expect(soloRejoinAsk.replies.join("\n")).toContain("Welcome back");
      expect(soloRejoinAsk.replies.join("\n")).toContain("first name");
      expect(soloRejoinAsk.replies.join("\n")).not.toContain("Reply start to resume");
      expect(await h.service.accounts.optedIn("friendship", soloPhone)).toBe(true);
      // Following up with "turn on friends" while pending MUST NOT silently drop with 0 reply.
      const soloFollowupTurnOn = await h.sendSms(soloPhone, "turn on friends");
      expect(soloFollowupTurnOn.replies.length).toBeGreaterThanOrEqual(1);
      const soloRejoined = await h.sendSms(soloPhone, "Alex, 1992, 10012");
      expect(soloRejoined.result).toBe("joined");
      const soloPerson = (await h.service.accounts.personFor(soloPhone))!;
      expect((await h.service.people.getMembership(soloPerson.id, "friendship"))?.state).toBe("active");

      // Also verify standalone join friends -> leave friends -> join friends -> turn on friends never drops.
      const solo2Phone = "+14155552775";
      await h.sendSms(solo2Phone, "join friends");
      await h.sendSms(solo2Phone, "Sam, 1991, 10012");
      const solo2Left = await h.sendSms(solo2Phone, "leave friends");
      expect(solo2Left.result).toBe("left");
      expect(solo2Left.replies.join("\n")).toContain('join friends');
      const solo2Join = await h.sendSms(solo2Phone, "join friends");
      expect(solo2Join.replies.join("\n")).toContain("Welcome back");
      const solo2TurnOn = await h.sendSms(solo2Phone, "turn on friends");
      expect(solo2TurnOn.replies.length).toBeGreaterThanOrEqual(1);
      expect(solo2TurnOn.replies.join("\n")).toContain("first name");
    } finally {
      await h.close();
    }
  });

  test("rejoining The Network preserves the lanes the member chose and never enrolls unrequested apps", async () => {
    const h = await createWebhookHarness("qa_network_rejoin_lanes", { useRealBlooioQueue: true });
    try {
      // Sibling path: a Career-only member who adds The Network through the
      // lane-consent question ("join network" -> "yes") also keeps only the
      // lane they chose.
      const lanePhone = "+14155552777";
      await h.sendSms(lanePhone, "join career");
      await h.sendSms(lanePhone, "Blair, 1991, 10012");
      const lanePerson = (await h.service.accounts.personFor(lanePhone))!;
      expect((await h.service.accounts.memberDomains(lanePerson.id, lanePhone)).enabledDomains).toEqual(["career"]);
      const laneAsk = await h.sendSms(lanePhone, "join network");
      expect(laneAsk.result).toBe("join_asked");
      expect((await h.sendSms(lanePhone, "yes")).result).toBe("joined");
      expect((await h.service.accounts.memberDomains(lanePerson.id, lanePhone)).enabledDomains).toEqual(["career"]);
      expect(await h.service.people.getMembership(lanePerson.id, "love")).toBeUndefined();
      expect(await h.service.people.getMembership(lanePerson.id, "friendship")).toBeUndefined();
      // The harm in the bug report is fabricated consent, so pin its absence
      // in the lane-consent branch too, not only in the rejoin branch below.
      expect(await h.service.accounts.optedIn("love", lanePhone)).toBe(false);
      expect(await h.service.accounts.optedIn("friendship", lanePhone)).toBe(false);

      const phone = "+14155552776";
      await h.sendSms(phone, "join network");
      await h.sendSms(phone, "Alex, 1990, 10012");
      await h.sendSms(phone, "work");
      const person = (await h.service.accounts.personFor(phone))!;
      expect((await h.service.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["career"]);
      expect(await h.service.people.getMembership(person.id, "love")).toBeUndefined();
      expect(await h.service.people.getMembership(person.id, "friendship")).toBeUndefined();

      expect((await h.sendSms(phone, "leave network")).result).toBe("left");
      expect((await h.sendSms(phone, "join network")).result).toBe("joined");

      // spec/product/policies.md: each app membership needs its own consent.
      // Rejoining The Network must not flip the never-selected Love and
      // Friendship lanes on.
      expect((await h.service.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["career"]);
      const rows = await h.service.people.listMemberDomains(person.id);
      expect(rows.filter(d => d.domain !== "career" && d.enabled)).toEqual([]);
      expect(rows.some(d => d.source === "inbound_rejoin" && d.domain !== "career")).toBe(false);

      const turnedOff = await h.sendSms(phone, "turn off work");
      expect(turnedOff.replies.join("\n")).not.toContain("Love");
      expect(turnedOff.replies.join("\n")).not.toContain("Friendship");
      expect((await h.service.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual([]);
      expect(await h.service.people.getMembership(person.id, "love")).toBeUndefined();
      expect(await h.service.people.getMembership(person.id, "friendship")).toBeUndefined();
      expect(await h.service.accounts.optedIn("love", phone)).toBe(false);
      expect(await h.service.accounts.optedIn("friendship", phone)).toBe(false);

      // Zero-lane member: turning every lane off, leaving, and rejoining The
      // Network must not resurrect any lane as a rejoin default.
      expect((await h.sendSms(phone, "leave network")).result).toBe("left");
      const zeroRejoin = await h.sendSms(phone, "join network");
      expect(zeroRejoin.result).toBe("joined");
      expect(zeroRejoin.replies.join("\n")).toContain("Welcome back to The Network, Alex.");
      expect(zeroRejoin.replies.join("\n")).not.toContain("Love");
      expect(zeroRejoin.replies.join("\n")).not.toContain("Friendship");
      expect((await h.service.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual([]);
      const zeroRows = await h.service.people.listMemberDomains(person.id);
      expect(zeroRows.filter(d => d.enabled)).toEqual([]);
      expect(zeroRows.some(d => d.source === "inbound_rejoin" && d.enabled)).toBe(false);
      expect(await h.service.accounts.optedIn("love", phone)).toBe(false);
      expect(await h.service.accounts.optedIn("friendship", phone)).toBe(false);

      // Multi-lane member: lanes enabled before leaving stay exactly as they
      // were across a Network leave/rejoin; only the rejoined app's own lane
      // (none, for The Network) may be re-enabled.
      const multiPhone = "+14155552775";
      await h.sendSms(multiPhone, "join network");
      await h.sendSms(multiPhone, "Robin, 1989, 10012");
      await h.sendSms(multiPhone, "work");
      const multiPerson = (await h.service.accounts.personFor(multiPhone))!;
      await h.service.people.setMemberDomain({
        personId: multiPerson.id, domain: "friendship", enabled: true,
        originBrand: "ntwrk", source: "test_seed", at: Date.now(),
      });
      const lanesBefore = [...(await h.service.accounts.memberDomains(multiPerson.id, multiPhone)).enabledDomains].sort();
      expect(lanesBefore).toEqual(["career", "friendship"]);
      expect((await h.sendSms(multiPhone, "leave network")).result).toBe("left");
      expect((await h.sendSms(multiPhone, "join network")).result).toBe("joined");
      expect([...(await h.service.accounts.memberDomains(multiPerson.id, multiPhone)).enabledDomains].sort()).toEqual(lanesBefore);
      expect(await h.service.accounts.optedIn("love", multiPhone)).toBe(false);
    } finally {
      await h.close();
    }
  });

  test("global STOP clears pending lane-consent maps so start + unrelated YES never bypasses explicit lane consent", async () => {
    const h = await createWebhookHarness("qa_stop_pending_cleanup", { useRealBlooioQueue: true });
    try {
      const phone = "+14155552780";
      await h.sendSms(phone, "join network");
      await h.sendSms(phone, "Casey, 1991, 10012");
      await h.sendSms(phone, "work");
      const person = (await h.service.accounts.personFor(phone))!;
      expect(await h.service.accounts.optedIn("ntwrk", phone)).toBe(true);
      expect(await h.service.accounts.optedIn("career", phone)).toBe(true);
      expect(await h.service.people.getMembership(person.id, "friendship")).toBeUndefined();

      // 1. Trigger pending lane-consent ask for friends (stashes pendingLaneConsents + pending_texts).
      const laneAsk = await h.sendSms(phone, "join friends");
      expect(laneAsk.result).toBe("join_asked");
      expect(laneAsk.replies.join("\n")).toContain("Reply yes to turn on friends");
      expect(await h.service.people.getPending(h.service.accounts.phoneHash(phone), "join", "friendship")).toBeDefined();

      // 2. Global STOP clears pending_texts AND in-memory pendingLaneConsents / pendingJoinDrafts / pendingJoinGeo.
      const stopped = await h.sendSms(phone, "STOP");
      expect(stopped.result).toBe("handled");
      expect(await h.service.people.getPending(h.service.accounts.phoneHash(phone), "join", "friendship")).toBeUndefined();

      // 3. Lowercase "start" resumes the active line, then an unrelated "YES" MUST NOT enroll friendship!
      const started = await h.sendSms(phone, "start");
      expect(started.result).toBe("handled");
      expect(started.replies).toEqual([ntwrkCopy.stopWelcomeBackPaused]);

      await h.sendSms(phone, "YES");
      expect(await h.service.accounts.optedIn("friendship", phone)).toBe(false);
      expect(await h.service.people.getMembership(person.id, "friendship")).toBeUndefined();

      // 4. Explicit rejoin ("join friends" -> "yes") now cleanly enrolls friendship with fresh consent.
      const freshAsk = await h.sendSms(phone, "join friends");
      expect(freshAsk.result).toBe("join_asked");
      expect(freshAsk.replies.join("\n")).toContain("Reply yes to turn on friends");
      const enrolled = await h.sendSms(phone, "yes");
      expect(enrolled.result).toBe("joined");
      expect(await h.service.accounts.optedIn("friendship", phone)).toBe(true);
      expect((await h.service.people.getMembership(person.id, "friendship"))?.state).toBe("active");
    } finally {
      await h.close();
    }
  });

  test("Devon peon.biz MY VOUCHES replies on direct Blooio webhook in both vouchingMode=off and soft_priority_vouch", async () => {
    const offH = await createWebhookHarness("qa_devon_off", { vouchingMode: "off" });
    try {
      const phone = "+14155555207";
      await offH.sendSms(phone, "join peon");
      await offH.sendSms(phone, "Devon, 1990, 10012");
      const res = await offH.sendSms(phone, "MY VOUCHES");
      expect(res.result).toBe("member_vouch");
      expect(res.replies.join("\n")).toContain("Vouching is currently turned off");
    } finally {
      await offH.close();
    }

    const liveH = await createWebhookHarness("qa_devon_live", { vouchingMode: "soft_priority_vouch" });
    try {
      const phone = "+14155555208";
      await liveH.sendSms(phone, "join peon");
      await liveH.sendSms(phone, "Devon, 1990, 10012");
      const res = await liveH.sendSms(phone, "MY VOUCHES");
      expect(res.result).toBe("member_vouch");
      expect(res.replies.length).toBe(1);
      expect(res.replies[0]).toMatch(/vouch/i);
    } finally {
      await liveH.close();
    }
  });

  test("exact static compliance copy (HELP/STOP/start/START stopWelcomeBackPaused/leave/underage) bypasses false-positive private facet match while modified templates and split-across-messages leaks in BOTH orders are leak-blocked", async () => {
    const h = await createWebhookHarness("qa_robin_help", { useRealBlooioQueue: true, matchingEnabled: false });
    try {
      // Seed another member in ntwrk with agent_private facets overlapping:
      // 1) APPS.ntwrk.brand.help ("no networking-heavy events")
      // 2) ntwrkCopy.stopWelcomeBackPaused ("messages are back on")
      // 3) a multi-word secret for split-across-messages thread leak tests ("secret orchid garden party")
      const seedPhone = "+14155559901";
      await h.sendSms(seedPhone, "join network");
      await h.sendSms(seedPhone, "Seed, 1990, 10012");
      const seedPerson = (await h.service.accounts.personFor(seedPhone))!;
      const seedMem = (await h.service.people.getMembership(seedPerson.id, "ntwrk"))!;
      const rt = h.service.runtimeFor("ntwrk")!;
      await rt.scoped(async tx => {
        await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status)
          values
            ('ntwrk', 'qa-seed-private-facet', ${seedMem.memberId}, 'boundary', 'no networking-heavy events', '{}'::text[], 'agent_private', 'said', 'chat', 1, 'confirmed'),
            ('ntwrk', 'qa-seed-paused-facet', ${seedMem.memberId}, 'boundary', 'messages are back on', '{}'::text[], 'agent_private', 'said', 'chat', 1, 'confirmed'),
            ('ntwrk', 'qa-seed-split-facet', ${seedMem.memberId}, 'boundary', 'secret orchid garden party', '{}'::text[], 'agent_private', 'said', 'chat', 1, 'confirmed'),
            ('ntwrk', 'qa-seed-cross-app-help', ${seedMem.memberId}, 'boundary', 'friends and plans in your city', '{}'::text[], 'agent_private', 'said', 'chat', 1, 'confirmed')`;
      });
      await rt.unitOfWork(() => {});

      const robinPhone = "+14155557481";
      // 1. Pre-join HELP delivers exact static compliance copy
      const preHelp = await h.sendSms(robinPhone, "HELP");
      expect(preHelp.result).toBe("handled");
      expect(preHelp.replies).toEqual([APPS.ntwrk.brand.help]);

      // 2. Underage static compliance decline delivers cleanly
      const minorPhone = "+14155557482";
      await h.sendSms(minorPhone, "join network");
      const underage = await h.sendSms(minorPhone, "Kid, 2011, 10012");
      expect(underage.result).toBe("under_age");
      expect(underage.replies.length).toBe(1);

      // 3. Post-join HELP, STOP, lowercase start, uppercase START (both delivering quiet-mode
      //    stopWelcomeBackPaused despite overlapping private facet!), and leave all deliver cleanly.
      const joinedPrompt = await h.sendSms(robinPhone, "join network");
      expect(joinedPrompt.replies.length).toBe(1);
      const joinedRobin = await h.sendSms(robinPhone, "Robin, 1993, 10012");
      expect(joinedRobin.replies.length).toBe(1);
      const postHelp = await h.sendSms(robinPhone, "HELP");
      expect(postHelp.result).toBe("handled");
      expect(postHelp.replies).toEqual([APPS.ntwrk.brand.help]);

      const stopped = await h.sendSms(robinPhone, "STOP");
      expect(stopped.result).toBe("handled");
      expect(stopped.replies).toEqual([APPS.ntwrk.brand.stop]);

      const startedLower = await h.sendSms(robinPhone, "start");
      expect(startedLower.result).toBe("handled");
      expect(startedLower.replies).toEqual([ntwrkCopy.stopWelcomeBackPaused]);

      await h.sendSms(robinPhone, "STOP");
      const startedUpper = await h.sendSms(robinPhone, "START");
      expect(startedUpper.result).toBe("handled");
      expect(startedUpper.replies).toEqual([ntwrkCopy.stopWelcomeBackPaused]);

      const left = await h.sendSms(robinPhone, "leave ntwrk.party");
      expect(left.result).toBe("left");
      expect(left.replies.length).toBe(1);

      const parkedValid = await h.sql<{ id: string; status: string }[]>`
        select id, status from platform.outbound where to_address in (${robinPhone}, ${minorPhone}) and status = 'parked_leak_review'`;
      expect(parkedValid).toEqual([]);

      // 4. Modified compliance templates (HELP + stopWelcomeBackPaused) and ordinary replies with
      //    private facets MUST STILL BE leak-blocked.
      const probePhone = "+14155557483";
      await h.sendSms(probePhone, "join network");
      await h.sendSms(probePhone, "Probe, 1993, 10012");
      await rt.adapter.direct(
        probePhone,
        `${APPS.ntwrk.brand.help} Extra: no networking-heavy events`,
        "qa:non-exact-compliance",
        "compliance",
      );
      await rt.adapter.direct(
        probePhone,
        `${ntwrkCopy.stopWelcomeBackPaused} Note: messages are back on for someone else`,
        "qa:modified-start-template",
        "compliance",
      );
      await rt.adapter.direct(
        probePhone,
        "Remember: no networking-heavy events for other members.",
        "qa:ordinary-reply-leak",
        "reply",
      );
      // Cross-app compliance copy (friendship HELP sent on ntwrk app) MUST NOT bypass ntwrk's leak guard.
      await rt.adapter.direct(
        probePhone,
        APPS.friendship.brand.help,
        "qa:cross-app-compliance-leak",
        "compliance",
      );
      await h.drainAll();

      const blockedRows = await h.sql<{ id: string; status: string; note: string | null }[]>`
        select id, status, note from platform.outbound
        where id in ('qa:cross-app-compliance-leak', 'qa:non-exact-compliance', 'qa:modified-start-template', 'qa:ordinary-reply-leak')
        order by id`;
      expect(blockedRows).toEqual([
        expect.objectContaining({ id: "qa:cross-app-compliance-leak", status: "parked_leak_review" }),
        expect.objectContaining({ id: "qa:modified-start-template", status: "parked_leak_review" }),
        expect.objectContaining({ id: "qa:non-exact-compliance", status: "parked_leak_review" }),
        expect.objectContaining({ id: "qa:ordinary-reply-leak", status: "parked_leak_review" }),
      ]);

      // 5. Narrowed trustedStaticCompliance split-across-messages leak guard in BOTH orders:
      //    Order A: non-exact compliance -> ordinary reply
      const splitPhoneA = "+14155557484";
      await h.sendSms(splitPhoneA, "join network");
      await h.sendSms(splitPhoneA, "SplitA, 1993, 10012");
      await rt.adapter.direct(splitPhoneA, "Custom notice mentioning secret orchid", "qa:split-a-1-comp", "compliance");
      await h.drainAll();
      await rt.adapter.direct(splitPhoneA, "and garden party details tomorrow.", "qa:split-a-2-reply", "reply");
      await h.drainAll();

      //    Order B: ordinary reply -> non-exact compliance
      const splitPhoneB = "+14155557485";
      await h.sendSms(splitPhoneB, "join network");
      await h.sendSms(splitPhoneB, "SplitB, 1993, 10012");
      await rt.adapter.direct(splitPhoneB, "First part: secret orchid", "qa:split-b-1-reply", "reply");
      await h.drainAll();
      await rt.adapter.direct(splitPhoneB, "Custom notice: garden party update", "qa:split-b-2-comp", "compliance");
      await h.drainAll();

      const splitRows = await h.sql<{ id: string; status: string; note: string | null }[]>`
        select id, status, note from platform.outbound
        where id in ('qa:split-a-1-comp', 'qa:split-a-2-reply', 'qa:split-b-1-reply', 'qa:split-b-2-comp')
        order by id`;
      expect(splitRows).toEqual([
        expect.objectContaining({ id: "qa:split-a-1-comp", status: "sent" }),
        expect.objectContaining({ id: "qa:split-a-2-reply", status: "parked_leak_review", note: expect.stringContaining("thread:") }),
        expect.objectContaining({ id: "qa:split-b-1-reply", status: "sent" }),
        expect.objectContaining({ id: "qa:split-b-2-comp", status: "parked_leak_review", note: expect.stringContaining("thread:") }),
      ]);
    } finally {
      await h.close();
    }
  });

  test("E2E PR #29424 live QA fixes: negated crypto excluded, alcohol-free bare draft preserved, humanized red lines, waitlist Skip + no double-parens, start quiet paused copy, cold my vouches/show my profile, and q3 one-on-one closing reply", async () => {
    const h = await createWebhookHarness("qa_e2e_9_fixes", {
      vouchingMode: "soft_priority_vouch",
      useRealBlooioQueue: true,
      matchingEnabled: true, // Even when NYC matchingEnabled=true, soft_priority_vouch sets quietProactive=true
    });
    try {
      // 1. Cold unregistered user sending "my vouches", "show my profile", and "show Maya's profile"
      const coldPhone = "+14155558901";
      const coldVouches = await h.sendSms(coldPhone, "my vouches");
      expect(coldVouches.replies.length).toBe(1);
      expect(coldVouches.replies[0]).toMatch(/not in The Network yet/i);
      expect(coldVouches.replies[0]).toContain("first name");

      const coldProfile = await h.sendSms(coldPhone, "show my profile");
      expect(coldProfile.replies.length).toBe(1);
      expect(coldProfile.replies[0]).toMatch(/don't have a profile/i);
      expect(coldProfile.replies[0]).toContain("first name");

      const coldOtherProfile = await h.sendSms(coldPhone, "show Maya's profile");
      expect(coldOtherProfile.replies.length).toBe(1);
      expect(coldOtherProfile.replies[0]).toContain("own number");

      // 2. Real ChatGPT bare draft with "alcohol-free" and "Not interested in flaky people or pushy crypto bros."
      const alexPhone = "+14155558902";
      const alexDraft =
        "I'm Alex, based in Brooklyn, looking for friends and professional connections. I'm into indie films, building software and specialty coffee. I appreciate reliable, genuine people and prefer alcohol-free hangouts. Not interested in flaky people or pushy crypto bros.";
      const bareDraftTurn = await h.sendSms(alexPhone, alexDraft);
      expect(bareDraftTurn.result).toBe("join_asked");
      expect(bareDraftTurn.replies.join("\n")).not.toContain("Totally free to join");
      expect(bareDraftTurn.replies.join("\n")).toContain("Got your draft.");

      const alexJoin = await h.sendSms(alexPhone, "Alex, 1995, Brooklyn NY");
      expect(alexJoin.result).toBe("joined");
      const alexLanes = await h.sendSms(alexPhone, "friends and work");
      expect(alexLanes.replies.join("\n")).toContain("both sides say yes first");
      expect(alexLanes.replies.join("\n")).not.toContain("double opt-in");

      const alexProfile = await h.sendSms(alexPhone, "show my profile");
      const alexProfText = alexProfile.replies.join("\n");
      expect(alexProfText).toContain("specialty coffee");
      expect(alexProfText).not.toMatch(/Tags:[^\n]*\bcrypto\b/i);
      expect(alexProfText).not.toMatch(/Tags:[^\n]*strict sober/i);
      expect(alexProfText).toContain("Red lines: alcohol-free");
      expect(alexProfText).not.toContain("strict_sober");
      expect(alexProfText).not.toContain("non_drinker");

      const alexTags = await h.sendSms(alexPhone, "my tags");
      expect(alexTags.replies.join("\n")).not.toMatch(/\bcrypto\b/i);

      // 3. "I don't drink coffee anymore" + peanut allergy -> NEVER non_drinker, humanized severe allergy
      const caseyPhone = "+14155558903";
      await h.sendSms(
        caseyPhone,
        "join network\nI love indie films and trail running. I don't drink coffee anymore. Allergic to peanuts. I'd rather avoid flaky people and pushy crypto bros.",
      );
      await h.sendSms(caseyPhone, "Casey, 1993, 10011");
      await h.sendSms(caseyPhone, "friends");
      const caseyProfile = await h.sendSms(caseyPhone, "show my profile");
      const caseyProfText = caseyProfile.replies.join("\n");
      expect(caseyProfText).toContain("Red lines: severe allergy");
      expect(caseyProfText).not.toContain("non_drinker");
      expect(caseyProfText).not.toContain("no alcohol");
      expect(caseyProfText).not.toContain("severe_allergen");
      expect(caseyProfText).not.toMatch(/Tags:[^\n]*\bcrypto\b/i);

      // 4. Waitlist London -> NO nested parens ((...)) and "Skip" replies warmly (never 0 reply)
      const rileyPhone = "+14155558904";
      await h.sendSms(rileyPhone, "hi");
      const rileyJoin = await h.sendSms(rileyPhone, "Riley, 1992, London");
      expect(rileyJoin.result).toBe("joined");
      expect(rileyJoin.replies.join("\n")).toContain("expansion waitlist");
      expect(rileyJoin.replies.join("\n")).not.toContain("((");
      expect(rileyJoin.replies.join("\n")).not.toContain("))");

      const rileySkip = await h.sendSms(rileyPhone, "Skip");
      expect(rileySkip.replies.length).toBe(1);
      expect(rileySkip.replies[0]).toContain("waitlist for London");

      // 5. Global STOP -> lowercase "start" in quietProactive mode uses stopWelcomeBackPaused even when matchingEnabled=true
      await h.sendSms(alexPhone, "STOP");
      const alexStart = await h.sendSms(alexPhone, "start");
      expect(alexStart.result).toBe("handled");
      expect(alexStart.replies).toEqual([ntwrkCopy.stopWelcomeBackPaused]);

      // 6. Answering "one-on-one" to q3 ("Last one for now: do you prefer one-on-one or small groups?") returns a warm reply
      const q3Phone = "+14155558905";
      await h.sendSms(q3Phone, "join friends");
      await h.sendSms(q3Phone, "Jordan, 1994, 10011");
      await h.sendSms(q3Phone, "I'm into climbing and board games.");
      const q3Ask = await h.sendSms(q3Phone, "Tuesday evenings");
      expect(q3Ask.replies.join("\n")).toMatch(/one-on-one or small groups/i);
      const q3Done = await h.sendSms(q3Phone, "one-on-one");
      expect(q3Done.replies.length).toBe(1);
      expect(q3Done.replies[0]).toMatch(/plenty to go on/i);
    } finally {
      await h.close();
    }
  });

  test("multi-member strict_sober/halal LeakGuard regression: Member B show my profile & my tags deliver cleanly while Member A's real agent_private secrets remain 100% blocked", async () => {
    const h = await createWebhookHarness("qa_multi_member_strict_sober_leakguard", {
      vouchingMode: "soft_priority_vouch",
      useRealBlooioQueue: true,
      matchingEnabled: false,
    });
    try {
      // 1. Member A joins with strict_sober + halal canonical red lines AND real agent_private secrets.
      const memberAPhone = "+14155559101";
      await h.sendSms(
        memberAPhone,
        "I'm Alex, based in Brooklyn, looking for friends. I'm into specialty coffee, keep halal, and prefer alcohol-free hangouts.",
      );
      await h.sendSms(memberAPhone, "Alex, 1995, Brooklyn NY");
      await h.sendSms(memberAPhone, "friends");

      const personA = (await h.service.accounts.personFor(memberAPhone))!;
      const memA = (await h.service.people.getMembership(personA.id, "ntwrk"))!;
      const rt = h.service.runtimeFor("ntwrk")!;
      await rt.scoped(async tx => {
        await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status)
          values
            ('ntwrk', 'qa-mA-secret-fact', ${memA.memberId}, 'fact', 'quietly interviewing at AcmeCorp', '{}'::text[], 'agent_private', 'said', 'chat', 1, 'confirmed'),
            ('ntwrk', 'qa-mA-secret-boundary', ${memA.memberId}, 'boundary', 'secret orchid club', '{}'::text[], 'agent_private', 'said', 'chat', 1, 'confirmed'),
            ('ntwrk', 'qa-mA-secret-recovery', ${memA.memberId}, 'boundary', 'attending AA meetings in Park Slope', '{}'::text[], 'agent_private', 'said', 'chat', 1, 'confirmed'),
            ('ntwrk', 'qa-mA-vegetarian', ${memA.memberId}, 'boundary', 'vegetarian', array['vegetarian'], 'agent_private', 'said', 'chat', 1, 'confirmed'),
            ('ntwrk', 'qa-mA-wheelchair', ${memA.memberId}, 'boundary', 'wheelchair_accessible', array['wheelchair_accessible'], 'agent_private', 'said', 'chat', 1, 'confirmed'),
            ('ntwrk', 'qa-mA-nut-allergy', ${memA.memberId}, 'boundary', 'nut_allergy', array['nut_allergy'], 'agent_private', 'said', 'chat', 1, 'confirmed'),
            ('ntwrk', 'qa-mA-availability', ${memA.memberId}, 'availability_pattern', 'Availability saved (morning:Mon); Quiet hours 22:00 to 07:00', '{}'::text[], 'agent_private', 'said', 'chat', 1, 'confirmed')`;
      });
      await rt.unitOfWork(() => {});

      // 2. Member B ALSO joins with strict_sober + halal (and mentions "sober" in their own bio).
      const memberBPhone = "+14155559102";
      await h.sendSms(
        memberBPhone,
        "I'm Jordan, based in Brooklyn, looking for friends and work connections. I'm sober, into specialty coffee, keep halal, and prefer alcohol-free hangouts.",
      );
      await h.sendSms(memberBPhone, "Jordan, 1994, Brooklyn NY");
      await h.sendSms(memberBPhone, "friends and work");

      // 3. Member B's own "show my profile" delivers cleanly (NEVER parked_leak_review!),
      //    shows Red lines: alcohol-free & halal, omits redundant "strict sober" from Tags:,
      //    and NEVER leaks Member A's secrets.
      const memberBProfile = await h.sendSms(memberBPhone, "show my profile");
      expect(memberBProfile.result).toBe("handled");
      expect(memberBProfile.replies.length).toBe(1);
      const profileText = memberBProfile.replies[0]!;
      expect(profileText).toContain("Red lines:");
      expect(profileText).toContain("alcohol-free");
      expect(profileText).toContain("halal");
      expect(profileText).toContain("specialty coffee");
      expect(profileText).not.toMatch(/Tags:[^\n]*strict sober/i);
      expect(profileText).not.toContain("AcmeCorp");
      expect(profileText).not.toContain("secret orchid club");
      expect(profileText).not.toContain("Park Slope");

      // 4. Member B's "my tags" (which lists the strict sober tag) also delivers cleanly without false-positive parking.
      const memberBTags = await h.sendSms(memberBPhone, "my tags");
      expect(memberBTags.result).toBe("member_tags");
      expect(memberBTags.replies.length).toBe(1);
      expect(memberBTags.replies[0]).toContain("specialty coffee");

      const parkedOwn = await h.sql<{ id: string; status: string; note: string | null }[]>`
        select id, status, note from platform.outbound
        where to_address = ${memberBPhone} and status = 'parked_leak_review'`;
      expect(parkedOwn).toEqual([]);

      // 5. Cross-member leak checks MUST STILL block:
      //    - Member A's real agent_private secrets
      //    - Member A's non-shared canonical boundary facets (vegetarian, wheelchair_accessible, nut_allergy)
      //    - Member A's availability_pattern ("Availability saved (morning:Mon); Quiet hours 22:00 to 07:00")
      //    - AND in a cross-member relay (alsoOwners non-empty), even shared tokens stay enforced!
      const personB = (await h.service.accounts.personFor(memberBPhone))!;
      const memB = (await h.service.people.getMembership(personB.id, "ntwrk"))!;
      const relaySources = rt.net.leakSources([memB.memberId as MemberId], ["other_sender" as MemberId]);
      expect(relaySources.forbidden).toContain("strict_sober");
      expect(relaySources.forbidden).toContain("vegetarian");
      expect(relaySources.forbidden).toContain("wheelchair_accessible");
      expect(relaySources.forbidden).toContain("nut_allergy");
      expect(relaySources.forbidden).toContain("Availability saved (morning:Mon); Quiet hours 22:00 to 07:00");
      expect(relaySources.facts).toContain("Availability saved (morning:Mon); Quiet hours 22:00 to 07:00");

      const sentBefore = h.sent.length;
      await rt.adapter.direct(
        memberBPhone,
        "By the way, someone here is quietly interviewing at AcmeCorp next week.",
        "qa:leak-secret-fact",
        "reply",
      );
      await rt.adapter.direct(
        memberBPhone,
        "Have you heard about the secret orchid club meetup?",
        "qa:leak-secret-boundary",
        "reply",
      );
      await rt.adapter.direct(
        memberBPhone,
        "Someone mentioned attending AA meetings in Park Slope.",
        "qa:leak-secret-recovery",
        "reply",
      );
      await rt.adapter.direct(
        memberBPhone,
        "Heads up, the other person is vegetarian so pick a spot with options.",
        "qa:leak-memberA-vegetarian",
        "reply",
      );
      await rt.adapter.direct(
        memberBPhone,
        "Make sure the venue is wheelchair_accessible for the other member.",
        "qa:leak-memberA-wheelchair",
        "reply",
      );
      await rt.adapter.direct(
        memberBPhone,
        "Their schedule says Availability saved (morning:Mon); Quiet hours 22:00 to 07:00.",
        "qa:leak-memberA-availability",
        "reply",
      );
      await h.drainAll();

      expect(h.sent.slice(sentBefore).filter(m => m.to === memberBPhone)).toEqual([]);
      const blockedSecrets = await h.sql<{ id: string; status: string; note: string | null }[]>`
        select id, status, note from platform.outbound
        where id in (
          'qa:leak-secret-fact',
          'qa:leak-secret-boundary',
          'qa:leak-secret-recovery',
          'qa:leak-memberA-vegetarian',
          'qa:leak-memberA-wheelchair',
          'qa:leak-memberA-availability'
        )
        order by id`;
      expect(blockedSecrets).toEqual([
        expect.objectContaining({ id: "qa:leak-memberA-availability", status: "parked_leak_review", note: expect.stringMatching(/^leak: forbidden:/) }),
        expect.objectContaining({ id: "qa:leak-memberA-vegetarian", status: "parked_leak_review", note: expect.stringMatching(/^leak: (?:forbidden|private_vocab):/) }),
        expect.objectContaining({ id: "qa:leak-memberA-wheelchair", status: "parked_leak_review", note: expect.stringMatching(/^leak: (?:forbidden|private_vocab):/) }),
        expect.objectContaining({ id: "qa:leak-secret-boundary", status: "parked_leak_review", note: expect.stringMatching(/^leak: forbidden:/) }),
        expect.objectContaining({ id: "qa:leak-secret-fact", status: "parked_leak_review", note: expect.stringMatching(/^leak: forbidden:/) }),
        expect.objectContaining({ id: "qa:leak-secret-recovery", status: "parked_leak_review", note: expect.stringMatching(/^leak: forbidden:/) }),
      ]);
    } finally {
      await h.close();
    }
  });
});
