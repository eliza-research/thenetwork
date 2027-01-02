import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { publicAppId, type AppId, MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS, keywordApp, lookingFor, parseJoinWithDraft } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import {
  appWiring, loveOnboarding, domainWiring,
} from "../service/packs.ts";
import { NetworkService, smsDomainCommand } from "../service/service.ts";

describe("generic domain wiring (packs.ts)", () => {
  test("domainWiring matches appWiring for love, career, friendship, and network", () => {
    const loveDomain = domainWiring("love", "nyc");
    const loveApp = appWiring("love", "nyc");
    expect(loveDomain.pack?.id).toBe(loveApp.pack?.id);
    expect(loveDomain.engine).toEqual(loveApp.engine);
    expect(loveDomain.plans).toBe(loveApp.plans);
    expect(loveDomain.prefs(28)).toEqual(loveApp.prefs(28));
    expect(loveDomain.prefs(16)).toEqual(loveApp.prefs(16));
    expect(loveDomain.prefs(16)).toEqual({ categoriesOptIn: [], romanceOptIn: false });
    expect(typeof loveDomain.hooks?.probe).toBe("function");
    expect(typeof loveDomain.hooks?.onboarding?.read).toBe("function");

    const careerDomain = domainWiring("career", "sf");
    const careerApp = appWiring("career", "sf");
    expect(careerDomain.pack).toBe(careerApp.pack);
    expect(careerDomain.engine).toEqual(careerApp.engine);
    expect(careerDomain.plans).toBe(careerApp.plans);
    expect(careerDomain.hooks?.postings).toBe(true);
    expect(careerDomain.prefs(30)).toEqual(careerApp.prefs(30));

    const friendshipDomain = domainWiring("friendship", "la");
    const friendshipApp = appWiring("friendship", "la");
    expect(friendshipDomain.pack).toBe(friendshipApp.pack);
    expect(friendshipDomain.engine).toEqual(friendshipApp.engine);
    expect(friendshipDomain.plansConfig).toBe(friendshipApp.plansConfig);
    expect(friendshipDomain.prefs(16)).toEqual(friendshipApp.prefs(16));

    const networkDomain = domainWiring("network", "nyc");
    const networkApp = appWiring("ntwrk", "nyc");
    expect(networkDomain.pack).toBeUndefined();
    expect(networkDomain.prefs(25)).toEqual(networkApp.prefs(25));

    expect(loveDomain.hooks?.onboarding).toBe(loveOnboarding);
  });

  test("smsDomainCommand parses domain commands without hijacking participation category controls", () => {
    expect(smsDomainCommand("enable love")).toEqual({ action: "enable", domains: ["love"] });
    expect(smsDomainCommand("enable career")).toEqual({ action: "enable", domains: ["career"] });
    expect(smsDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["love"] });
    expect(smsDomainCommand("enable business")).toEqual({ action: "enable", domains: ["career"] });
    expect(smsDomainCommand("also match me for business")).toEqual({ action: "enable", domains: ["career"] });
    expect(smsDomainCommand("disable dating")).toEqual({ action: "disable", domains: ["love"] });
    expect(smsDomainCommand("my domains")).toEqual({ action: "list", domains: [] });
    expect(smsDomainCommand("I love my friends")).toBeNull();
    expect(keywordApp("I love my friends")).toBeUndefined();
    expect(lookingFor("I love my friends")).not.toContain("love");
    expect(keywordApp("love")).toBe("love");
    expect(lookingFor("love")).toEqual(["love"]);
    expect(lookingFor("love and friendship")).toEqual(["friendship", "love"]);
    expect(lookingFor("all three except love")).toEqual(["friendship", "career"]);
    expect(lookingFor("friends")).toEqual(["friendship"]);
    expect(smsDomainCommand("Turn on dating suggestions")).toBeNull();
    expect(smsDomainCommand("Turn off hobby suggestions")).toBeNull();
    expect(smsDomainCommand("We're hiring a data analyst, start in 2 weeks")).toBeNull();
    expect(smsDomainCommand("I have to drop my friend off at the airport")).toBeNull();
    expect(smsDomainCommand("Pause me until next Friday, I'm slammed at work")).toBeNull();
  });

  test("questions and explicit uncertainty do not enable a domain (F30)", () => {
    // A questioned or qualified enable is not an explicit selection, however it
    // is phrased; the command prefix alone must not reactivate a left app.
    for (const text of [
      "rejoin dating?",
      "rejoin dating? I'm not sure",
      "turn on dating? I'm still not sure",
      "rejoin friends? actually no",
      "rejoin dating, I'm not sure",
      "turn on dating. I'm not sure",
      "rejoin friends, actually no",
      "can you turn on friends?",
      "rejoin dating, maybe",
      "rejoin dating, perhaps",
      "turn on friends, perhaps",
      "rejoin friends, actually, no",
      "rejoin dating, no thank you",
      "rejoin dating, not certain",
      "rejoin dating, uncertain",
      "rejoin dating, I do not know",
      "rejoin dating, never-mind",
      "rejoin dating, don’t know",
      "rejoin dating, I'm not really sure",
      "rejoin dating, idk",
      "rejoin dating, I guess",
      // Whole-message matching is deliberate (fail closed on consent): the
      // uncertainty need not attach to the enabled domain.
      "turn on friends, maybe dating later",
      "rejoin dating, no thanks to career",
    ]) {
      expect(smsDomainCommand(text), text).toBeNull();
      expect(keywordApp(text), text).toBeUndefined();
    }
    expect(keywordApp("join love?")).toBeUndefined();
    expect(keywordApp("love?")).toBeUndefined();
    expect(parseJoinWithDraft("join friends\nI'm not sure about this whole thing")).toBeUndefined();
    // A draft that retracts itself at the end is not a join either.
    expect(parseJoinWithDraft("join friends\nAlex in NYC, into bouldering. Actually never mind")).toBeUndefined();
    expect(parseJoinWithDraft("join friends\nAlex in NYC, into bouldering, actually never-mind")).toBeUndefined();
    expect(parseJoinWithDraft("join friends\nAlex in NYC, into bouldering. I'm not sure")).toBeUndefined();
    expect(parseJoinWithDraft("join friends\nI'm not really sure about this whole thing")).toBeUndefined();
    expect(parseJoinWithDraft("join friends\nidk, maybe later on")).toBeUndefined();
    expect(parseJoinWithDraft("join friends\nI guess I could try this out")).toBeUndefined();
    expect(parseJoinWithDraft("join friends\nAlex in NYC, into bouldering. I'm not really sure")).toBeUndefined();
    expect(parseJoinWithDraft("join friends\nAlex in NYC, into bouldering. idk")).toBeUndefined();
    expect(parseJoinWithDraft("join friends\nAlex in NYC, into bouldering. I guess")).toBeUndefined();
    // keywordApp only matches a whole-message keyword, so qualified forms
    // already name no app; pin that beside the smsDomainCommand cases above.
    expect(keywordApp("join love maybe")).toBeUndefined();
    expect(keywordApp("maybe love")).toBeUndefined();
    // Affirmative forms, list questions, and real join drafts still work.
    expect(smsDomainCommand("rejoin dating")).toEqual({ action: "enable", domains: ["love"] });
    expect(smsDomainCommand("rejoin friends please")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(smsDomainCommand("turn on friends")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(smsDomainCommand("turn on friends. thanks")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(smsDomainCommand("what domains am i in?")).toEqual({ action: "list", domains: [] });
    expect(keywordApp("rejoin dating")).toBe("love");
    expect(keywordApp("join love.")).toBe("love");
    expect(parseJoinWithDraft("join friends\nAlex in NYC, into bouldering and coffee?")?.app).toBe("friendship");
  });
});

describe.skipIf(!pgAvailable)("unified domain onboarding & mid-lifecycle SMS expansion", () => {
  const secret = "synthetic-unified-domains-test-secret-2026";
  const clock = new SimClock(Date.UTC(2026, 10, 20, 16));
  let url = "";
  let sql: SQL;
  let service: NetworkService;
  let seq = 0;

  const sendTurn = async (from: string, text: string, app?: AppId) => {
    clock.advance(MINUTE);
    const input: TurnRequest = {
      messageId: `ud-${++seq}`,
      from,
      text,
      channel: "blooio",
      to: null,
      transport: "imessage",
      receivedAt: clock.now(),
      ...(app ? { app: publicAppId(app) } : {}),
    };
    const body = JSON.stringify(input);
    const auth = await svcSign(secret, {
      method: "POST",
      path: TURN_PATH,
      id: input.messageId,
      body,
      nowS: Math.floor(clock.now() / 1000),
    });
    const res = await service.fetch(new Request(`http://localhost${TURN_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body,
    }));
    expect(res.status).toBe(200);
    return res.json() as Promise<{ outcome: string; app?: string; replies?: string[] }>;
  };

  beforeAll(async () => {
    url = await migratedDb("unified_domains");
    sql = new SQL(url);
    service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      adapter: () => new DryRunAdapter(() => {}),
      env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: false },
        { id: "love:nyc", matchingEnabled: false },
        { id: "career:nyc", matchingEnabled: false },
        { id: "friendship:nyc", matchingEnabled: false },
      ],
    });
    await service.start();
  }, 120_000);

  afterAll(async () => {
    await service?.close();
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("onboarding through each landing page enables the corresponding domain", async () => {
    const cases: Array<{ phone: string; app: "love" | "career" | "friendship"; expected: string[] }> = [
      { phone: "+12125550201", app: "love", expected: ["love"] },
      { phone: "+12125550202", app: "career", expected: ["career"] },
      { phone: "+12125550203", app: "friendship", expected: ["friendship"] },
    ];
    for (const c of cases) {
      const joined = await service.accounts.join(APPS[c.app], { e164: c.phone, personId: null }, {
        firstName: "Alex",
        age: 29,
        homeCity: "nyc",
        consent: { sms: true, wording: APPS[c.app].consent.text },
      });
      expect(joined.ok).toBe(true);
      const person = (await service.accounts.personFor(c.phone))!;
      const domains = await service.accounts.memberDomains(person.id, c.phone);
      expect(domains.enabledDomains).toEqual(c.expected);
    }

    // SMS join on a lander also initializes the lander's default domain.
    const smsPhone = "+12125550204";
    await sendTurn(smsPhone, "slop.date");
    await sendTurn(smsPhone, "Sam, 31");
    const smsPerson = (await service.accounts.personFor(smsPhone))!;
    const smsDomains = await service.accounts.memberDomains(smsPerson.id, smsPhone);
    expect(smsDomains.enabledDomains).toEqual(["love"]);
  }, 60_000);

  test("an adult can enable career, list domains and disable love over SMS", async () => {
    const phone = "+12125550210";
    const joined = await service.accounts.join(APPS.love, { e164: phone, personId: null }, {
      firstName: "Maya",
      age: 30,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.love.consent.text },
    });
    expect(joined.ok).toBe(true);
    const person = (await service.accounts.personFor(phone))!;
    expect((await service.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["love"]);

    // Enable career via SMS
    const enableCareer = await sendTurn(phone, "enable business", "love");
    expect(enableCareer.outcome).toBe("handled");
    expect(enableCareer.replies?.[0]).toContain("Career is on");
    expect(enableCareer.replies?.[0]).toContain("Love");
    expect(enableCareer.replies?.[0]).toContain("Career");

    const afterEnable = await service.accounts.memberDomains(person.id, phone);
    expect(afterEnable.enabledDomains).toEqual(["love", "career"]);
    const careerMembership = await service.people.getMembership(person.id, "career");
    expect(careerMembership?.state).toBe("active");
    const careerMembers = await sql`select id, account_status, participation_state from network.members where app_id = 'career' and person_id = ${person.id}::uuid`;
    expect(careerMembers).toHaveLength(1);
    expect(careerMembers[0]).toMatchObject({ account_status: "active", participation_state: "normal" });
    expect(await service.accounts.optedIn("career", phone)).toBe(true);

    // Check "my domains"
    const listed = await sendTurn(phone, "my domains", "love");
    expect(listed.outcome).toBe("handled");
    expect(listed.replies?.[0]).toContain("Love, Career");
    expect(listed.replies?.[0]).toContain("Friendship");

    // Disable love via SMS without affecting career
    const disableLove = await sendTurn(phone, "disable dating", "love");
    expect(disableLove.outcome).toBe("handled");
    expect(disableLove.replies?.[0]).toContain("Turned off Love");
    expect(disableLove.replies?.[0]).toContain("Career");

    const afterDisable = await service.accounts.memberDomains(person.id, phone);
    expect(afterDisable.enabledDomains).toEqual(["career"]);
    const loveMembership = await service.people.getMembership(person.id, "love");
    expect(loveMembership?.state).toBe("paused");
    const loveMembers = await sql`select participation_state from network.members where app_id = 'love' and person_id = ${person.id}::uuid`;
    expect(loveMembers[0]?.participation_state).toBe("paused");
    const careerAfter = await service.people.getMembership(person.id, "career");
    expect(careerAfter?.state).toBe("active");

    // Re-enable love via SMS resumes backing partition
    const reEnableLove = await sendTurn(phone, "also match me for dating", "career");
    expect(reEnableLove.outcome).toBe("handled");
    expect(reEnableLove.replies?.[0]).toContain("Love is back on");
    expect((await service.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["love", "career"]);
    expect((await service.people.getMembership(person.id, "love"))?.state).toBe("active");
    const loveResumed = await sql`select participation_state from network.members where app_id = 'love' and person_id = ${person.id}::uuid`;
    expect(loveResumed[0]?.participation_state).toBe("normal");
  }, 60_000);

  test("minor (13-17) gets hard refusal for enable love / enable career while friendship keeps working", async () => {
    const phone = "+12125550220";
    const joined = await service.accounts.join(APPS.friendship, { e164: phone, personId: null }, {
      firstName: "Jordan",
      age: 16,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.friendship.consent.text },
    });
    expect(joined.ok).toBe(true);
    const person = (await service.accounts.personFor(phone))!;
    expect((await service.accounts.memberDomains(person.id, phone))).toEqual({
      enabledDomains: ["friendship"],
      availableDomains: ["friendship"],
    });

    const tryLove = await sendTurn(phone, "enable dating", "friendship");
    expect(tryLove.outcome).toBe("handled");
    expect(tryLove.replies?.[0]).toContain("under 18");
    expect(tryLove.replies?.[0]).toContain("friendship");
    expect(await service.people.getMembership(person.id, "love")).toBeUndefined();

    const tryCareer = await sendTurn(phone, "enable business", "friendship");
    expect(tryCareer.outcome).toBe("handled");
    expect(tryCareer.replies?.[0]).toContain("under 18");
    expect(await service.people.getMembership(person.id, "career")).toBeUndefined();

    const listed = await sendTurn(phone, "my domains", "friendship");
    expect(listed.outcome).toBe("handled");
    expect(listed.replies?.[0]).toContain("Friendship");
    expect(listed.replies?.[0]).not.toContain("Love");
    expect(listed.replies?.[0]).not.toContain("Career");

    // Verify 0 love/career rows in member_domains and network.members
    const finalDomains = await service.accounts.memberDomains(person.id, phone);
    expect(finalDomains.enabledDomains).toEqual(["friendship"]);
    const forbiddenMembers = await sql`select app_id from network.members where app_id in ('love', 'career') and person_id = ${person.id}::uuid`;
    expect(forbiddenMembers).toHaveLength(0);
    expect((await service.people.getMembership(person.id, "friendship"))?.state).toBe("active");
  }, 60_000);

  test("unified multi-lane signup provisions memberships, consent events, and network.members for all opted-in lanes", async () => {
    const phone = "+12125550231";
    const joined = await service.accounts.join(APPS.career, { e164: phone, personId: null }, {
      firstName: "Devon",
      age: 30,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.career.consent.text },
      domains: ["career", "friendship"],
    });
    expect(joined.ok).toBe(true);
    const person = (await service.accounts.personFor(phone))!;
    expect((await service.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["friendship", "career"]);
    expect((await service.people.getMembership(person.id, "career"))?.state).toBe("active");
    expect((await service.people.getMembership(person.id, "friendship"))?.state).toBe("active");
    expect(await service.people.getMembership(person.id, "love")).toBeUndefined();
    expect(await service.accounts.optedIn("career", phone)).toBe(true);
    expect(await service.accounts.optedIn("friendship", phone)).toBe(true);
    const members = await sql`select app_id, account_status, participation_state from network.members where person_id = ${person.id}::uuid order by app_id`;
    expect(members.map(r => [r.app_id, r.account_status, r.participation_state])).toEqual([
      ["career", "active", "normal"],
      ["friendship", "active", "normal"],
    ]);
  }, 60_000);

  test("manageMemberDomains provisions and pauses network.members with career isolation and blocks under safety quarantine", async () => {
    const phone = "+12125550232";
    const joined = await service.accounts.join(APPS.love, { e164: phone, personId: null }, {
      firstName: "River",
      age: 29,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.love.consent.text },
    });
    expect(joined.ok).toBe(true);
    const person = (await service.accounts.personFor(phone))!;
    const loveMembership = (await service.people.getMembership(person.id, "love"))!;
    await service.people.putMembership({
      ...loveMembership,
      profile: {
        ...loveMembership.profile,
        homeCity: "nyc",
        about: "PRIVATE_LOVE_BIO_SECRET",
        looksRating: 9,
        photos: ["https://cdn.example/private-photo.jpg"],
      },
    });

    const webEnable = await service.manageMemberDomains({
      personId: person.id,
      e164: phone,
      originBrand: "love",
      source: "api",
      enable: ["career"],
    });
    expect(webEnable.blocked).toEqual([]);
    expect(webEnable.enabledDomains).toEqual(["love", "career"]);

    const careerMembership = (await service.people.getMembership(person.id, "career"))!;
    expect(careerMembership.state).toBe("active");
    expect(careerMembership.firstName).toBe("River");
    expect(JSON.stringify(careerMembership.profile)).not.toContain("PRIVATE_LOVE_BIO_SECRET");
    expect(careerMembership.profile).not.toHaveProperty("looksRating");
    expect(careerMembership.profile).not.toHaveProperty("photos");
    expect(await service.accounts.optedIn("career", phone)).toBe(true);
    const careerRows = await sql`select account_status, participation_state from network.members where person_id = ${person.id}::uuid and app_id = 'career'`;
    expect(careerRows).toEqual([{ account_status: "active", participation_state: "normal" }]);

    const mcpEnable = await service.manageMemberDomains({
      personId: person.id,
      e164: phone,
      originBrand: "career",
      source: "mcp",
      enable: ["friendship"],
    });
    expect(mcpEnable.blocked).toEqual([]);
    expect(mcpEnable.enabledDomains).toEqual(["love", "friendship", "career"]);
    const friendshipRows = await sql`select account_status, participation_state from network.members where person_id = ${person.id}::uuid and app_id = 'friendship'`;
    expect(friendshipRows).toEqual([{ account_status: "active", participation_state: "normal" }]);

    const mcpDisable = await service.manageMemberDomains({
      personId: person.id,
      e164: phone,
      originBrand: "career",
      source: "mcp",
      disable: ["love"],
    });
    expect(mcpDisable.blocked).toEqual([]);
    expect(mcpDisable.enabledDomains).toEqual(["friendship", "career"]);
    const lovePaused = await sql`select participation_state from network.members where person_id = ${person.id}::uuid and app_id = 'love'`;
    expect(lovePaused).toEqual([{ participation_state: "paused" }]);

    await service.accounts.recordSafetyQuarantine(person.id, "safety_review", "love");
    for (const source of ["api", "mcp"] as const) {
      const blocked = await service.manageMemberDomains({
        personId: person.id,
        e164: phone,
        originBrand: "career",
        source,
        enable: ["love"],
      });
      expect(blocked.blocked).toEqual([{ domain: "love", reason: "held" }]);
    }
    const loveStillPaused = await sql`select participation_state from network.members where person_id = ${person.id}::uuid and app_id = 'love'`;
    expect(loveStillPaused).toEqual([{ participation_state: "paused" }]);
  }, 60_000);

  test("minor multi-lane signup creates zero love or career memberships or network.members", async () => {
    const phone = "+12125550233";
    const joined = await service.accounts.join(APPS.friendship, { e164: phone, personId: null }, {
      firstName: "Avery",
      age: 16,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.friendship.consent.text },
      domains: ["love", "career", "friendship"],
    });
    expect(joined.ok).toBe(true);
    const person = (await service.accounts.personFor(phone))!;
    expect(await service.accounts.memberDomains(person.id, phone)).toEqual({
      enabledDomains: ["friendship"],
      availableDomains: ["friendship"],
    });
    expect(await service.people.getMembership(person.id, "love")).toBeUndefined();
    expect(await service.people.getMembership(person.id, "career")).toBeUndefined();
    const restrictedMembers = await sql`select app_id from network.members where person_id = ${person.id}::uuid and app_id in ('love', 'career')`;
    expect(restrictedMembers).toHaveLength(0);
  }, 60_000);

  test("unchecking primary lane on love pauses love runtime until re-enabled, and ntwrk domains:[] pauses ntwrk", async () => {
    const lovePhone = "+12125550234";
    const loveJoin = await service.accounts.join(APPS.love, { e164: lovePhone, personId: null }, {
      firstName: "Casey",
      age: 29,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.love.consent.text },
      domains: ["friendship"],
    });
    expect(loveJoin.ok).toBe(true);
    const lovePerson = (await service.accounts.personFor(lovePhone))!;
    expect((await service.accounts.memberDomains(lovePerson.id, lovePhone)).enabledDomains).toEqual(["friendship"]);
    const loveBefore = await sql`select account_status, participation_state from network.members where person_id = ${lovePerson.id}::uuid and app_id = 'love'`;
    expect(loveBefore).toEqual([{ account_status: "active", participation_state: "paused" }]);
    const friendshipRows = await sql`select account_status, participation_state from network.members where person_id = ${lovePerson.id}::uuid and app_id = 'friendship'`;
    expect(friendshipRows).toEqual([{ account_status: "active", participation_state: "normal" }]);

    const reEnable = await service.manageMemberDomains({
      personId: lovePerson.id,
      e164: lovePhone,
      originBrand: "love",
      source: "api",
      enable: ["love"],
    });
    expect(reEnable.blocked).toEqual([]);
    expect(reEnable.enabledDomains).toEqual(["love", "friendship"]);
    const loveAfter = await sql`select account_status, participation_state from network.members where person_id = ${lovePerson.id}::uuid and app_id = 'love'`;
    expect(loveAfter).toEqual([{ account_status: "active", participation_state: "normal" }]);

    const ntwrkPhone = "+12125550235";
    await service.accounts.invite(APPS.ntwrk, ntwrkPhone);
    const ntwrkJoin = await service.accounts.join(APPS.ntwrk, { e164: ntwrkPhone, personId: null }, {
      firstName: "Quinn",
      age: 30,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.ntwrk.consent.text },
      domains: [],
    });
    expect(ntwrkJoin.ok).toBe(true);
    const ntwrkPerson = (await service.accounts.personFor(ntwrkPhone))!;
    expect((await service.accounts.memberDomains(ntwrkPerson.id, ntwrkPhone)).enabledDomains).toEqual([]);
    const ntwrkRows = await sql`select account_status, participation_state from network.members where person_id = ${ntwrkPerson.id}::uuid and app_id = 'ntwrk'`;
    expect(ntwrkRows).toEqual([{ account_status: "active", participation_state: "paused" }]);
  }, 60_000);

  test("legacy ntwrk join without domains reconciles backing runtimes on manageMemberDomains save", async () => {
    const phone = "+12125550236";
    await service.accounts.invite(APPS.ntwrk, phone);
    const joined = await service.accounts.join(APPS.ntwrk, { e164: phone, personId: null }, {
      firstName: "Taylor",
      age: 31,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.ntwrk.consent.text },
    });
    expect(joined.ok).toBe(true);
    const person = (await service.accounts.personFor(phone))!;
    const saved = await service.manageMemberDomains({
      personId: person.id,
      e164: phone,
      originBrand: "ntwrk",
      source: "api",
      enable: [],
      disable: ["career"],
    });
    expect(saved.blocked).toEqual([]);
    expect(saved.enabledDomains).toEqual(["love", "friendship"]);
    const activeMembers = await sql`select app_id, participation_state from network.members where person_id = ${person.id}::uuid order by app_id`;
    expect(activeMembers).toEqual([
      { app_id: "friendship", participation_state: "normal" },
      { app_id: "love", participation_state: "normal" },
      { app_id: "ntwrk", participation_state: "normal" },
    ]);
  }, 60_000);
});
