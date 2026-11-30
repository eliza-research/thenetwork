import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import {
  appWiring, businessHooks, datingHooks, datingOnboarding, datingVenue, domainWiring, peonHooks, slopHooks,
  slopOnboarding, slopVenue,
} from "../service/packs.ts";
import { NetworkService, smsDomainCommand } from "../service/service.ts";

describe("generic domain wiring (packs.ts)", () => {
  test("domainWiring matches legacy appWiring for dating, business, friendship, and network", () => {
    const dWiring = domainWiring("dating", "nyc");
    const sWiring = appWiring("slop", "nyc");
    expect(dWiring.pack?.id).toBe(sWiring.pack?.id);
    expect(dWiring.engine).toEqual(sWiring.engine);
    expect(dWiring.plans).toBe(sWiring.plans);
    expect(dWiring.prefs(28)).toEqual(sWiring.prefs(28));
    expect(dWiring.prefs(16)).toEqual(sWiring.prefs(16));
    expect(dWiring.prefs(16)).toEqual({ categoriesOptIn: [], romanceOptIn: false });
    expect(typeof dWiring.hooks?.probe).toBe("function");
    expect(typeof dWiring.hooks?.onboarding?.read).toBe("function");

    const bWiring = domainWiring("business", "sf");
    const pWiring = appWiring("peon", "sf");
    expect(bWiring.pack).toBe(pWiring.pack);
    expect(bWiring.engine).toEqual(pWiring.engine);
    expect(bWiring.plans).toBe(pWiring.plans);
    expect(bWiring.hooks?.postings).toBe(true);
    expect(bWiring.prefs(30)).toEqual(pWiring.prefs(30));

    const fWiring = domainWiring("friendship", "la");
    const frWiring = appWiring("friends", "la");
    expect(fWiring.pack).toBe(frWiring.pack);
    expect(fWiring.engine).toEqual(frWiring.engine);
    expect(fWiring.plansConfig).toBe(frWiring.plansConfig);
    expect(fWiring.prefs(16)).toEqual(frWiring.prefs(16));

    const nWiring = domainWiring("network", "nyc");
    const ntWiring = appWiring("ntwrk", "nyc");
    expect(nWiring.pack).toBeUndefined();
    expect(nWiring.prefs(25)).toEqual(ntWiring.prefs(25));

    expect(slopHooks).toBe(datingHooks);
    expect(peonHooks).toBe(businessHooks);
    expect(slopOnboarding).toBe(datingOnboarding);
    expect(slopVenue).toBe(datingVenue);
  });

  test("smsDomainCommand parses domain commands without hijacking participation category controls", () => {
    expect(smsDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
    expect(smsDomainCommand("enable business")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("also match me for business")).toEqual({ action: "enable", domains: ["business"] });
    expect(smsDomainCommand("disable dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(smsDomainCommand("my domains")).toEqual({ action: "list", domains: [] });
    expect(smsDomainCommand("Turn on dating suggestions")).toBeNull();
    expect(smsDomainCommand("Turn off hobby suggestions")).toBeNull();
    expect(smsDomainCommand("We're hiring a data analyst, start in 2 weeks")).toBeNull();
    expect(smsDomainCommand("I have to drop my friend off at the airport")).toBeNull();
    expect(smsDomainCommand("Pause me until next Friday, I'm slammed at work")).toBeNull();
  });
});

describe.skipIf(!pgAvailable)("unified domain onboarding & mid-lifecycle SMS expansion", () => {
  const secret = "synthetic-unified-domains-test-secret-2026";
  const clock = new SimClock(Date.UTC(2026, 10, 20, 16));
  let url = "";
  let sql: SQL;
  let service: NetworkService;
  let seq = 0;

  const sendTurn = async (from: string, text: string, app?: TurnRequest["app"]) => {
    clock.advance(MINUTE);
    const input: TurnRequest = {
      messageId: `ud-${++seq}`,
      from,
      text,
      channel: "blooio",
      to: null,
      transport: "imessage",
      receivedAt: clock.now(),
      ...(app ? { app } : {}),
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
        { id: "slop:nyc", matchingEnabled: false },
        { id: "peon:nyc", matchingEnabled: false },
        { id: "friends:nyc", matchingEnabled: false },
      ],
    });
    await service.start();
  }, 120_000);

  afterAll(async () => {
    await service?.close();
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("lander onboarding initializes default domain (slop -> dating, peon -> business, friends -> friendship)", async () => {
    const cases: Array<{ phone: string; app: "slop" | "peon" | "friends"; expected: string[] }> = [
      { phone: "+12125550201", app: "slop", expected: ["dating"] },
      { phone: "+12125550202", app: "peon", expected: ["business"] },
      { phone: "+12125550203", app: "friends", expected: ["friendship"] },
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
    expect(smsDomains.enabledDomains).toEqual(["dating"]);
  }, 60_000);

  test("adult mid-lifecycle SMS expansion enables business, lists domains, and disables dating cleanly", async () => {
    const phone = "+12125550210";
    const joined = await service.accounts.join(APPS.slop, { e164: phone, personId: null }, {
      firstName: "Maya",
      age: 30,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.slop.consent.text },
    });
    expect(joined.ok).toBe(true);
    const person = (await service.accounts.personFor(phone))!;
    expect((await service.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["dating"]);

    // Enable business via SMS
    const enableBiz = await sendTurn(phone, "enable business", "slop");
    expect(enableBiz.outcome).toBe("handled");
    expect(enableBiz.replies?.[0]).toContain("Enabled Business");
    expect(enableBiz.replies?.[0]).toContain("Dating");
    expect(enableBiz.replies?.[0]).toContain("Business");

    const afterEnable = await service.accounts.memberDomains(person.id, phone);
    expect(afterEnable.enabledDomains).toEqual(["dating", "business"]);
    const peonMembership = await service.people.getMembership(person.id, "peon");
    expect(peonMembership?.state).toBe("active");
    const peonMembers = await sql`select id, account_status, participation_state from network.members where app_id = 'peon' and person_id = ${person.id}::uuid`;
    expect(peonMembers).toHaveLength(1);
    expect(peonMembers[0]).toMatchObject({ account_status: "active", participation_state: "normal" });
    expect(await service.accounts.optedIn("peon", phone)).toBe(true);

    // Check "my domains"
    const listed = await sendTurn(phone, "my domains", "slop");
    expect(listed.outcome).toBe("handled");
    expect(listed.replies?.[0]).toContain("Dating, Business");
    expect(listed.replies?.[0]).toContain("Friendship");

    // Disable dating via SMS without affecting business
    const disableDating = await sendTurn(phone, "disable dating", "slop");
    expect(disableDating.outcome).toBe("handled");
    expect(disableDating.replies?.[0]).toContain("Disabled Dating");
    expect(disableDating.replies?.[0]).toContain("Business");

    const afterDisable = await service.accounts.memberDomains(person.id, phone);
    expect(afterDisable.enabledDomains).toEqual(["business"]);
    const slopMembership = await service.people.getMembership(person.id, "slop");
    expect(slopMembership?.state).toBe("paused");
    const slopMembers = await sql`select participation_state from network.members where app_id = 'slop' and person_id = ${person.id}::uuid`;
    expect(slopMembers[0]?.participation_state).toBe("paused");
    const peonAfter = await service.people.getMembership(person.id, "peon");
    expect(peonAfter?.state).toBe("active");

    // Re-enable dating via SMS resumes backing partition
    const reEnableDating = await sendTurn(phone, "also match me for dating", "peon");
    expect(reEnableDating.outcome).toBe("handled");
    expect(reEnableDating.replies?.[0]).toContain("Enabled Dating");
    expect((await service.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["dating", "business"]);
    expect((await service.people.getMembership(person.id, "slop"))?.state).toBe("active");
    const slopResumed = await sql`select participation_state from network.members where app_id = 'slop' and person_id = ${person.id}::uuid`;
    expect(slopResumed[0]?.participation_state).toBe("normal");
  }, 60_000);

  test("minor (13-17) gets hard refusal for enable dating / enable business while friendship keeps working", async () => {
    const phone = "+12125550220";
    const joined = await service.accounts.join(APPS.friends, { e164: phone, personId: null }, {
      firstName: "Jordan",
      age: 16,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.friends.consent.text },
    });
    expect(joined.ok).toBe(true);
    const person = (await service.accounts.personFor(phone))!;
    expect((await service.accounts.memberDomains(person.id, phone))).toEqual({
      enabledDomains: ["friendship"],
      availableDomains: ["friendship"],
    });

    const tryDating = await sendTurn(phone, "enable dating", "friends");
    expect(tryDating.outcome).toBe("handled");
    expect(tryDating.replies?.[0]).toContain("under 18");
    expect(tryDating.replies?.[0]).toContain("friendship");
    expect(await service.people.getMembership(person.id, "slop")).toBeUndefined();

    const tryBusiness = await sendTurn(phone, "enable business", "friends");
    expect(tryBusiness.outcome).toBe("handled");
    expect(tryBusiness.replies?.[0]).toContain("under 18");
    expect(await service.people.getMembership(person.id, "peon")).toBeUndefined();

    const listed = await sendTurn(phone, "my domains", "friends");
    expect(listed.outcome).toBe("handled");
    expect(listed.replies?.[0]).toContain("Friendship");
    expect(listed.replies?.[0]).not.toContain("Dating");
    expect(listed.replies?.[0]).not.toContain("Business");

    // Verify 0 dating/business rows in member_domains and network.members
    const finalDomains = await service.accounts.memberDomains(person.id, phone);
    expect(finalDomains.enabledDomains).toEqual(["friendship"]);
    const forbiddenMembers = await sql`select app_id from network.members where app_id in ('slop', 'peon') and person_id = ${person.id}::uuid`;
    expect(forbiddenMembers).toHaveLength(0);
    expect((await service.people.getMembership(person.id, "friends"))?.state).toBe("active");
  }, 60_000);

  test("unified multi-lane signup provisions memberships, consent events, and network.members for all opted-in lanes", async () => {
    const phone = "+12125550231";
    const joined = await service.accounts.join(APPS.peon, { e164: phone, personId: null }, {
      firstName: "Devon",
      age: 30,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.peon.consent.text },
      domains: ["business", "friendship"],
    });
    expect(joined.ok).toBe(true);
    const person = (await service.accounts.personFor(phone))!;
    expect((await service.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["friendship", "business"]);
    expect((await service.people.getMembership(person.id, "peon"))?.state).toBe("active");
    expect((await service.people.getMembership(person.id, "friends"))?.state).toBe("active");
    expect(await service.people.getMembership(person.id, "slop")).toBeUndefined();
    expect(await service.accounts.optedIn("peon", phone)).toBe(true);
    expect(await service.accounts.optedIn("friends", phone)).toBe(true);
    const members = await sql`select app_id, account_status, participation_state from network.members where person_id = ${person.id}::uuid order by app_id`;
    expect(members.map(r => [r.app_id, r.account_status, r.participation_state])).toEqual([
      ["friends", "active", "normal"],
      ["peon", "active", "normal"],
    ]);
  }, 60_000);

  test("manageMemberDomains provisions and pauses network.members with business firewall and blocks under safety quarantine", async () => {
    const phone = "+12125550232";
    const joined = await service.accounts.join(APPS.slop, { e164: phone, personId: null }, {
      firstName: "River",
      age: 29,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.slop.consent.text },
    });
    expect(joined.ok).toBe(true);
    const person = (await service.accounts.personFor(phone))!;
    const slopMembership = (await service.people.getMembership(person.id, "slop"))!;
    await service.people.putMembership({
      ...slopMembership,
      profile: {
        ...slopMembership.profile,
        homeCity: "nyc",
        about: "PRIVATE_DATING_BIO_SECRET",
        looksRating: 9,
        photos: ["https://cdn.example/private-photo.jpg"],
      },
    });

    const webEnable = await service.manageMemberDomains({
      personId: person.id,
      e164: phone,
      originBrand: "slop",
      source: "api",
      enable: ["business"],
    });
    expect(webEnable.blocked).toEqual([]);
    expect(webEnable.enabledDomains).toEqual(["dating", "business"]);

    const peonMembership = (await service.people.getMembership(person.id, "peon"))!;
    expect(peonMembership.state).toBe("active");
    expect(peonMembership.firstName).toBe("River");
    expect(JSON.stringify(peonMembership.profile)).not.toContain("PRIVATE_DATING_BIO_SECRET");
    expect(peonMembership.profile).not.toHaveProperty("looksRating");
    expect(peonMembership.profile).not.toHaveProperty("photos");
    expect(await service.accounts.optedIn("peon", phone)).toBe(true);
    const peonRows = await sql`select account_status, participation_state from network.members where person_id = ${person.id}::uuid and app_id = 'peon'`;
    expect(peonRows).toEqual([{ account_status: "active", participation_state: "normal" }]);

    const mcpEnable = await service.manageMemberDomains({
      personId: person.id,
      e164: phone,
      originBrand: "peon",
      source: "mcp",
      enable: ["friendship"],
    });
    expect(mcpEnable.blocked).toEqual([]);
    expect(mcpEnable.enabledDomains).toEqual(["dating", "friendship", "business"]);
    const friendsRows = await sql`select account_status, participation_state from network.members where person_id = ${person.id}::uuid and app_id = 'friends'`;
    expect(friendsRows).toEqual([{ account_status: "active", participation_state: "normal" }]);

    const mcpDisable = await service.manageMemberDomains({
      personId: person.id,
      e164: phone,
      originBrand: "peon",
      source: "mcp",
      disable: ["dating"],
    });
    expect(mcpDisable.blocked).toEqual([]);
    expect(mcpDisable.enabledDomains).toEqual(["friendship", "business"]);
    const slopPaused = await sql`select participation_state from network.members where person_id = ${person.id}::uuid and app_id = 'slop'`;
    expect(slopPaused).toEqual([{ participation_state: "paused" }]);

    await service.accounts.recordSafetyQuarantine(person.id, "safety_review", "slop");
    for (const source of ["api", "mcp"] as const) {
      const blocked = await service.manageMemberDomains({
        personId: person.id,
        e164: phone,
        originBrand: "peon",
        source,
        enable: ["dating"],
      });
      expect(blocked.blocked).toEqual([{ domain: "dating", reason: "held" }]);
    }
    const slopStillPaused = await sql`select participation_state from network.members where person_id = ${person.id}::uuid and app_id = 'slop'`;
    expect(slopStillPaused).toEqual([{ participation_state: "paused" }]);
  }, 60_000);

  test("minor multi-lane signup creates zero slop or peon memberships or network.members", async () => {
    const phone = "+12125550233";
    const joined = await service.accounts.join(APPS.friends, { e164: phone, personId: null }, {
      firstName: "Avery",
      age: 16,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.friends.consent.text },
      domains: ["dating", "business", "friendship"],
    });
    expect(joined.ok).toBe(true);
    const person = (await service.accounts.personFor(phone))!;
    expect(await service.accounts.memberDomains(person.id, phone)).toEqual({
      enabledDomains: ["friendship"],
      availableDomains: ["friendship"],
    });
    expect(await service.people.getMembership(person.id, "slop")).toBeUndefined();
    expect(await service.people.getMembership(person.id, "peon")).toBeUndefined();
    const restrictedMembers = await sql`select app_id from network.members where person_id = ${person.id}::uuid and app_id in ('slop', 'peon')`;
    expect(restrictedMembers).toHaveLength(0);
  }, 60_000);

  test("unchecking primary lane on slop pauses slop runtime until re-enabled, and ntwrk domains:[] pauses ntwrk", async () => {
    const slopPhone = "+12125550234";
    const slopJoin = await service.accounts.join(APPS.slop, { e164: slopPhone, personId: null }, {
      firstName: "Casey",
      age: 29,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.slop.consent.text },
      domains: ["friendship"],
    });
    expect(slopJoin.ok).toBe(true);
    const slopPerson = (await service.accounts.personFor(slopPhone))!;
    expect((await service.accounts.memberDomains(slopPerson.id, slopPhone)).enabledDomains).toEqual(["friendship"]);
    const slopBefore = await sql`select account_status, participation_state from network.members where person_id = ${slopPerson.id}::uuid and app_id = 'slop'`;
    expect(slopBefore).toEqual([{ account_status: "active", participation_state: "paused" }]);
    const friendsRows = await sql`select account_status, participation_state from network.members where person_id = ${slopPerson.id}::uuid and app_id = 'friends'`;
    expect(friendsRows).toEqual([{ account_status: "active", participation_state: "normal" }]);

    const reEnable = await service.manageMemberDomains({
      personId: slopPerson.id,
      e164: slopPhone,
      originBrand: "slop",
      source: "api",
      enable: ["dating"],
    });
    expect(reEnable.blocked).toEqual([]);
    expect(reEnable.enabledDomains).toEqual(["dating", "friendship"]);
    const slopAfter = await sql`select account_status, participation_state from network.members where person_id = ${slopPerson.id}::uuid and app_id = 'slop'`;
    expect(slopAfter).toEqual([{ account_status: "active", participation_state: "normal" }]);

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
      disable: ["business"],
    });
    expect(saved.blocked).toEqual([]);
    expect(saved.enabledDomains).toEqual(["dating", "friendship"]);
    const activeMembers = await sql`select app_id, participation_state from network.members where person_id = ${person.id}::uuid order by app_id`;
    expect(activeMembers).toEqual([
      { app_id: "friends", participation_state: "normal" },
      { app_id: "ntwrk", participation_state: "normal" },
      { app_id: "slop", participation_state: "normal" },
    ]);
  }, 60_000);
});
