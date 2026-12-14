import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  APPS, availableDomainsForAge, defaultDomainsForBrand, lookingForDomains, parseDomainCommand,
  type AppId,
} from "../src/apps.ts";
import { updateMemberDomains } from "../src/accounts.ts";
import { createPublicApi, type PublicApi } from "../src/api.ts";
import type { OtpProvider } from "../src/otp.ts";
import { PgPeopleStore } from "../src/pg-store.ts";
import { MemoryPhotoStore, PhotoService, type PhotoStorage } from "../src/photos.ts";
import { MemoryPeopleStore, type PeopleStore } from "../src/store.ts";
import { addMember, call as mcpCall, connect as mcpConnect, origin as mcpOrigin, PHONE_A, rpc as mcpRpc, setup as mcpSetup } from "../../mcp/test/harness.ts";
import { dropDb, migratedDb, pgAvailable } from "./pg.ts";

const HOSTS: Record<AppId, string> = {
  ntwrk: "localhost:5101",
  slop: "localhost:5102",
  peon: "localhost:5103",
  friends: "localhost:5104",
};

const consentOf = (app: AppId) => ({ sms: true, wording: APPS[app].consent.text });

class FakeOtp implements OtpProvider {
  readonly name = "fake";
  readonly codes = new Map<string, string>();
  sent = 0;
  async send(e164: string) {
    this.sent++;
    const code = String(100000 + Math.floor(this.sent * 7919) % 900000);
    this.codes.set(e164, code);
    return { code };
  }
}

let phoneSeq = 500;
let ipSeq = 50;
const newPhone = () => {
  phoneSeq++;
  return `+1${String(212 + Math.floor(phoneSeq / 100))}55501${String(phoneSeq % 100).padStart(2, "0")}`;
};

interface Ctx {
  ip: string;
  api: PublicApi;
  store: PeopleStore;
  otp: FakeOtp;
  clock: { t: number };
}

function makeCtx(store: PeopleStore): Ctx {
  const clock = { t: Date.UTC(2026, 10, 28, 12) };
  const otp = new FakeOtp();
  const api = createPublicApi({
    store,
    otp,
    now: () => clock.t,
    env: { PLATFORM_ENV: "dev" },
    ipOf: req => req.headers.get("x-real-ip") ?? "unknown",
    minStartMs: 0,
    minVerifyMs: 0,
    log: () => {},
  });
  return { ip: `198.51.100.${++ipSeq}`, api, store, otp, clock };
}

async function callApi(c: Ctx, app: AppId, method: string, path: string, body?: unknown, cookie?: string) {
  const res = (await c.api.fetch(new Request(`http://${HOSTS[app]}${path}`, {
    method,
    headers: {
      host: HOSTS[app],
      "x-real-ip": c.ip,
      ...(body ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })))!;
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, setCookie: res.headers.get("set-cookie") ?? "" };
}

async function login(c: Ctx, app: AppId, phone: string): Promise<string> {
  expect((await callApi(c, app, "POST", "/api/auth/otp/start", { phone })).status).toBe(200);
  const v = await callApi(c, app, "POST", "/api/auth/otp/verify", { phone, code: c.otp.codes.get(phone) });
  expect(v.status).toBe(200);
  c.clock.t += 31_000;
  return v.setCookie.split(";")[0]!;
}

describe("domain brand defaults, age rules, and natural command parsing", () => {
  test("defaultDomainsForBrand maps each lander brand and enforces age gating", () => {
    expect(defaultDomainsForBrand("slop", 25)).toEqual(["dating"]);
    expect(defaultDomainsForBrand("peon", 25)).toEqual(["business"]);
    expect(defaultDomainsForBrand("friends", 25)).toEqual(["friendship"]);
    expect(defaultDomainsForBrand("ntwrk", 25)).toEqual(["dating", "friendship", "business"]);

    expect(defaultDomainsForBrand("slop", 16)).toEqual([]);
    expect(defaultDomainsForBrand("peon", 16)).toEqual([]);
    expect(defaultDomainsForBrand("friends", 16)).toEqual(["friendship"]);
    expect(defaultDomainsForBrand("ntwrk", 16)).toEqual(["friendship"]);

    expect(defaultDomainsForBrand("slop", 12)).toEqual([]);
    expect(defaultDomainsForBrand("peon", 12)).toEqual([]);
    expect(defaultDomainsForBrand("friends", 12)).toEqual([]);
    expect(defaultDomainsForBrand("ntwrk", 12)).toEqual([]);

    expect(defaultDomainsForBrand("slop")).toEqual(["dating"]);
    expect(defaultDomainsForBrand("ntwrk")).toEqual(["dating", "friendship", "business"]);
  });

  test("availableDomainsForAge enforces adult, teen, under-13, and unknown age rules", () => {
    expect(availableDomainsForAge(28)).toEqual(["dating", "friendship", "business"]);
    expect(availableDomainsForAge(18)).toEqual(["dating", "friendship", "business"]);
    expect(availableDomainsForAge(17)).toEqual(["friendship"]);
    expect(availableDomainsForAge(13)).toEqual(["friendship"]);
    expect(availableDomainsForAge(12)).toEqual([]);
    expect(availableDomainsForAge(null)).toEqual([]);
    expect(availableDomainsForAge(undefined)).toEqual([]);
  });

  test("parseDomainCommand recognizes enable, disable, list, and aliases while ignoring prose", () => {
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("turn on business")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("also match me for dating and business")).toEqual({ action: "enable", domains: ["dating", "business"] });
    expect(parseDomainCommand("add friendship")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("opt in to hiring and romance")).toEqual({ action: "enable", domains: ["business", "dating"] });
    expect(parseDomainCommand("disable dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(parseDomainCommand("turn off business")).toEqual({ action: "disable", domains: ["business"] });
    expect(parseDomainCommand("stop slop")).toEqual({ action: "disable", domains: ["dating"] });
    expect(parseDomainCommand("my domains")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("what domains am i in?")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("I work at a bank")).toBeNull();
    expect(parseDomainCommand("hello there")).toBeNull();
  });

  test("lookingForDomains maps natural preferences to DomainIds", () => {
    expect(lookingForDomains("friends and dating")).toEqual(["friendship", "dating"]);
    expect(lookingForDomains("looking for business and hiring")).toEqual(["business"]);
    expect(lookingForDomains("everything")).toEqual(["friendship", "dating", "business"]);
    expect(lookingForDomains("I work at a bank")).toEqual([]);
  });
});

const pgUrls: string[] = [];
afterAll(async () => {
  for (const url of pgUrls) await dropDb(url);
});

const stores: Array<{ name: string; make: () => Promise<PeopleStore>; skip: boolean }> = [
  { name: "memory", make: async () => new MemoryPeopleStore(), skip: false },
  {
    name: "postgres",
    make: async () => {
      const url = await migratedDb("member_domains");
      pgUrls.push(url);
      return new PgPeopleStore(url);
    },
    skip: !pgAvailable,
  },
];

for (const s of stores) {
  describe.skipIf(s.skip)(`member domains lifecycle (${s.name} store)`, () => {
    let store: PeopleStore;
    beforeAll(async () => { store = await s.make(); }, 120_000);
    afterAll(async () => { await (store as PgPeopleStore).close?.(); });

    test("join initializes brand default domains and GET /api/me surfaces enabledDomains & availableDomains", async () => {
      const c = makeCtx(store);
      const phone = newPhone();
      const cookie = await login(c, "friends", phone);
      const j = await callApi(c, "friends", "POST", "/api/join", {
        firstName: "Maya", age: 27, consent: consentOf("friends"),
      }, cookie);
      expect(j.status).toBe(200);

      const me = await callApi(c, "friends", "GET", "/api/me", undefined, cookie);
      expect(me.status).toBe(200);
      expect(me.body.enabledDomains).toEqual(["friendship"]);
      expect(me.body.availableDomains).toEqual(["dating", "friendship", "business"]);

      const ntwrkPhone = newPhone();
      await c.api.accounts.invite(APPS.ntwrk, ntwrkPhone);
      const ntwrkCookie = await login(c, "ntwrk", ntwrkPhone);
      expect((await callApi(c, "ntwrk", "POST", "/api/join", {
        firstName: "Alex", age: 30, consent: consentOf("ntwrk"),
      }, ntwrkCookie)).status).toBe(200);
      const ntwrkMe = await callApi(c, "ntwrk", "GET", "/api/me", undefined, ntwrkCookie);
      expect(ntwrkMe.body.enabledDomains).toEqual(["dating", "friendship", "business"]);
    });

    test("a STOP member's refused lanes save returns the stored domains, not empty arrays", async () => {
      const c = makeCtx(store);
      const phone = newPhone();
      const cookie = await login(c, "friends", phone);
      expect((await callApi(c, "friends", "POST", "/api/join", {
        firstName: "Ruth", age: 27, consent: consentOf("friends"),
      }, cookie)).status).toBe(200);
      expect((await callApi(c, "friends", "POST", "/api/me/stop", {}, cookie)).status).toBe(200);
      const refused = await callApi(c, "friends", "POST", "/api/me/domains", { enable: ["dating"] }, cookie);
      expect(refused.status).toBe(403);
      expect(refused.body.error).toBe("stopped");
      expect(refused.body.enabledDomains).toEqual(["friendship"]);
      expect(refused.body.availableDomains).toEqual(["dating", "friendship", "business"]);
    });

    test("mid-lifecycle domain expansion and disabling via POST /api/me/domains provisions/pauses backing memberships", async () => {
      const c = makeCtx(store);
      const phone = newPhone();
      const cookie = await login(c, "friends", phone);
      expect((await callApi(c, "friends", "POST", "/api/join", {
        firstName: "Sam", age: 29, consent: consentOf("friends"),
      }, cookie)).status).toBe(200);
      const person = (await c.api.accounts.personFor(phone))!;

      const bad = await callApi(c, "friends", "POST", "/api/me/domains", { enable: ["invalid_domain"] }, cookie);
      expect(bad.status).toBe(400);

      const expand = await callApi(c, "friends", "POST", "/api/me/domains", { enable: ["dating", "business"] }, cookie);
      expect(expand.status).toBe(200);
      expect(expand.body).toEqual({
        ok: true,
        enabledDomains: ["dating", "friendship", "business"],
        availableDomains: ["dating", "friendship", "business"],
        blocked: [],
      });
      expect((await store.getMembership(person.id, "slop"))?.state).toBe("active");
      expect((await store.getMembership(person.id, "peon"))?.state).toBe("active");

      const disable = await callApi(c, "friends", "POST", "/api/me/domains", { disable: ["dating"] }, cookie);
      expect(disable.status).toBe(200);
      expect(disable.body).toEqual({
        ok: true,
        enabledDomains: ["friendship", "business"],
        availableDomains: ["dating", "friendship", "business"],
        blocked: [],
      });
      expect((await store.getMembership(person.id, "slop"))?.state).toBe("paused");
      expect((await store.getMembership(person.id, "peon"))?.state).toBe("active");
    });

    test("START does not reactivate a membership paused by disabling its domain", async () => {
      if (!(store instanceof PgPeopleStore)) return;
      const c = makeCtx(store);
      const phone = newPhone();
      const cookie = await login(c, "friends", phone);
      expect((await callApi(c, "friends", "POST", "/api/join", {
        firstName: "Sam", age: 29, consent: consentOf("friends"),
      }, cookie)).status).toBe(200);
      const person = (await c.api.accounts.personFor(phone))!;
      expect((await callApi(c, "friends", "POST", "/api/me/domains", { enable: ["dating"] }, cookie)).status).toBe(200);
      expect((await store.getMembership(person.id, "slop"))?.state).toBe("active");
      expect((await callApi(c, "friends", "POST", "/api/me/domains", { disable: ["dating"] }, cookie)).status).toBe(200);
      expect((await store.getMembership(person.id, "slop"))?.state).toBe("paused");

      const start = await store.recordCarrierStart({
        e164: phone, app: "slop", line: null, state: "opted_in",
        source: "keyword:start", wording: "START keyword", ref: "test-start", at: c.clock.t,
      }, c.api.accounts.phoneHash(phone));
      expect(start).toBe("recorded");
      expect((await store.getMembership(person.id, "slop"))?.state).toBe("paused");
      expect((await c.api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["friendship"]);
    });

    test("minors are hard-refused on dating/business expansion and ageLowered immediately revokes dating & business", async () => {
      const c = makeCtx(store);
      const teenPhone = newPhone();
      const teenCookie = await login(c, "friends", teenPhone);
      expect((await callApi(c, "friends", "POST", "/api/join", {
        firstName: "Riley", age: 16, consent: consentOf("friends"),
      }, teenCookie)).status).toBe(200);
      const teen = (await c.api.accounts.personFor(teenPhone))!;

      const teenMe = await callApi(c, "friends", "GET", "/api/me", undefined, teenCookie);
      expect(teenMe.body.enabledDomains).toEqual(["friendship"]);
      expect(teenMe.body.availableDomains).toEqual(["friendship"]);

      const refused = await callApi(c, "friends", "POST", "/api/me/domains", { enable: ["dating", "business"] }, teenCookie);
      expect(refused.status).toBe(403);
      expect(refused.body).toEqual({
        ok: false,
        error: "domain_not_allowed",
        blocked: [
          { domain: "dating", reason: "minor_restricted" },
          { domain: "business", reason: "minor_restricted" },
        ],
        enabledDomains: ["friendship"],
        availableDomains: ["friendship"],
      });
      expect(await store.getMembership(teen.id, "slop")).toBeUndefined();
      expect(await store.getMembership(teen.id, "peon")).toBeUndefined();

      const adultToTeenPhone = newPhone();
      const adultCookie = await login(c, "slop", adultToTeenPhone);
      expect((await callApi(c, "slop", "POST", "/api/join", {
        firstName: "Jordan", age: 24, consent: consentOf("slop"),
      }, adultCookie)).status).toBe(200);
      const person = (await c.api.accounts.personFor(adultToTeenPhone))!;
      const expanded = await updateMemberDomains({
        store,
        personId: person.id,
        enable: ["friendship", "business"],
        originBrand: "slop",
        now: c.clock.t,
      });
      expect(expanded.enabledDomains).toEqual(["dating", "friendship", "business"]);

      await c.api.accounts.recordAge(adultToTeenPhone, person, 16);
      const afterRows = await store.listMemberDomains(person.id);
      const enabledAfter = afterRows.filter(r => r.enabled).map(r => r.domain);
      expect(enabledAfter).toEqual(["friendship"]);
      const datingRow = afterRows.find(r => r.domain === "dating");
      const businessRow = afterRows.find(r => r.domain === "business");
      expect(datingRow?.enabled).toBe(false);
      expect(datingRow?.source).toBe("age_lowered");
      expect(businessRow?.enabled).toBe(false);
      expect(businessRow?.source).toBe("age_lowered");
    });

    test("photos gate allows slop and adult ntwrk with dating enabled, while refusing friends, peon, and minors", async () => {
      const c = makeCtx(store);
      const memBytes = new Map<string, Uint8Array>();
      const storage: PhotoStorage = {
        kind: "local",
        async put(k, b) { memBytes.set(k, b); },
        async get(k) { return memBytes.get(k); },
        async delete(k) { memBytes.delete(k); },
      };
      const photos = new PhotoService({
        people: store,
        meta: new MemoryPhotoStore(),
        storage,
        signingKey: "test-key",
        now: () => c.clock.t,
        eligible: async () => true,
      });

      const phone = newPhone();
      await c.api.accounts.invite(APPS.ntwrk, phone);
      const cookie = await login(c, "ntwrk", phone);
      expect((await callApi(c, "ntwrk", "POST", "/api/join", {
        firstName: "Casey", age: 26, consent: consentOf("ntwrk"),
      }, cookie)).status).toBe(200);
      const person = (await c.api.accounts.personFor(phone))!;

      expect(await photos.mayTake(person.id, "slop")).toBeUndefined();
      expect(await photos.mayTake(person.id, "ntwrk")).toBeUndefined();
      expect(await photos.mayTake(person.id, "friends")).toBe("app_not_allowed");
      expect(await photos.mayTake(person.id, "peon")).toBe("app_not_allowed");

      await updateMemberDomains({ store, personId: person.id, disable: ["dating"], now: c.clock.t });
      expect(await photos.mayTake(person.id, "ntwrk")).toBe("app_not_allowed");
    });

    test("unified signup accepts multi-lane opt-in, rejects invalid domains, clamps minors to friendship, and refuses under-13", async () => {
      const c = makeCtx(store);
      const adultPhone = newPhone();
      const adultCookie = await login(c, "peon", adultPhone);

      const badDomain = await callApi(c, "peon", "POST", "/api/join", {
        firstName: "Devon", age: 29, consent: consentOf("peon"), domains: ["not_a_lane"],
      }, adultCookie);
      expect(badDomain.status).toBe(400);
      expect(badDomain.body.error).toBe("invalid_domain");
      expect(await c.api.accounts.personFor(adultPhone)).toBeUndefined();

      const adultJoin = await callApi(c, "peon", "POST", "/api/join", {
        firstName: "Devon", age: 29, homeCity: "sf", consent: consentOf("peon"), domains: ["business", "friendship"],
      }, adultCookie);
      expect(adultJoin.status).toBe(200);
      const adult = (await c.api.accounts.personFor(adultPhone))!;
      expect((await c.api.accounts.memberDomains(adult.id, adultPhone)).enabledDomains).toEqual(["friendship", "business"]);
      expect((await store.getMembership(adult.id, "peon"))?.state).toBe("active");
      expect((await store.getMembership(adult.id, "friends"))?.state).toBe("active");
      expect(await store.getMembership(adult.id, "slop")).toBeUndefined();

      const minorPhone = newPhone();
      const minorCookie = await login(c, "friends", minorPhone);
      const minorJoin = await callApi(c, "friends", "POST", "/api/join", {
        firstName: "Skye", age: 16, homeCity: "nyc", consent: consentOf("friends"), domains: ["dating", "business", "friendship"],
      }, minorCookie);
      expect(minorJoin.status).toBe(200);
      const minor = (await c.api.accounts.personFor(minorPhone))!;
      expect(await c.api.accounts.memberDomains(minor.id, minorPhone)).toEqual({
        enabledDomains: ["friendship"],
        availableDomains: ["friendship"],
      });
      expect(await store.getMembership(minor.id, "slop")).toBeUndefined();
      expect(await store.getMembership(minor.id, "peon")).toBeUndefined();

      const minorSlopPhone = newPhone();
      const minorSlopCookie = await login(c, "slop", minorSlopPhone);
      const minorSlopJoin = await callApi(c, "slop", "POST", "/api/join", {
        firstName: "Pat", age: 15, consent: consentOf("slop"), domains: ["dating", "business"],
      }, minorSlopCookie);
      expect(minorSlopJoin.status).toBe(200);
      const minorSlop = (await c.api.accounts.personFor(minorSlopPhone))!;
      expect((await c.api.accounts.memberDomains(minorSlop.id, minorSlopPhone)).enabledDomains).toEqual([]);
      expect(await store.getMembership(minorSlop.id, "peon")).toBeUndefined();

      const kidPhone = newPhone();
      const kidCookie = await login(c, "friends", kidPhone);
      const kidJoin = await callApi(c, "friends", "POST", "/api/join", {
        firstName: "Kid", age: 12, consent: consentOf("friends"), domains: ["friendship"],
      }, kidCookie);
      expect(kidJoin.status).toBe(400);
      expect(kidJoin.body.error).toBe("under_age");
      expect(await c.api.accounts.personFor(kidPhone)).toBeUndefined();
      const kidCookie2 = await login(c, "friends", kidPhone);
      const retryAdult = await callApi(c, "friends", "POST", "/api/join", {
        firstName: "Kid", age: 25, consent: consentOf("friends"), domains: ["dating", "friendship"],
      }, kidCookie2);
      expect(retryAdult.status).toBe(400);
      expect(retryAdult.body.error).toBe("under_age");
    });

    test("disableMemberDomains persists disabled rows for legacy members without member_domains rows", async () => {
      const c = makeCtx(store);
      const legacyPhone = newPhone();
      const legacy = await c.api.accounts.createPerson(legacyPhone, "otp_sms", 26);
      await store.putMembership({
        app: "slop",
        personId: legacy.id,
        memberId: `legacy_slop_${legacy.id}`,
        state: "active",
        review: null,
        firstName: "Legacy",
        profile: {},
        joinedAt: c.clock.t,
        leftAt: null,
      });
      if (store instanceof PgPeopleStore) {
        expect((await store.sql`select count(*)::int as n from platform.member_domains where person_id = ${legacy.id}::uuid`)[0].n).toBe(0);
      }
      expect(await store.listMemberDomains(legacy.id)).toMatchObject([{ domain: "dating", enabled: true, source: "membership_fallback" }]);
      expect((await c.api.accounts.memberDomains(legacy.id, legacyPhone)).enabledDomains).toEqual(["dating"]);

      await c.api.accounts.recordAge(legacyPhone, legacy, 16);
      const rows = await store.listMemberDomains(legacy.id);
      const datingRow = rows.find(r => r.domain === "dating");
      expect(datingRow).toMatchObject({ enabled: false, source: "age_lowered" });
      expect((await c.api.accounts.memberDomains(legacy.id, legacyPhone)).enabledDomains).toEqual([]);
    });

    test("legacy member joining another app keeps the fallback-enabled domain", async () => {
      const c = makeCtx(store);
      const legacyPhone = newPhone();
      const legacy = await c.api.accounts.createPerson(legacyPhone, "otp_sms", 26);
      await store.putMembership({
        app: "slop",
        personId: legacy.id,
        memberId: `legacy_slop_${legacy.id}`,
        state: "active",
        review: null,
        firstName: "Legacy",
        profile: {},
        joinedAt: c.clock.t,
        leftAt: null,
      });
      expect((await c.api.accounts.memberDomains(legacy.id, legacyPhone)).enabledDomains).toEqual(["dating"]);
      const friendsCookie = await login(c, "friends", legacyPhone);
      const joined = await callApi(c, "friends", "POST", "/api/join", {
        firstName: "Legacy", age: 26, consent: consentOf("friends"), domains: ["friendship"],
      }, friendsCookie);
      expect(joined.status).toBe(200);
      expect((await c.api.accounts.memberDomains(legacy.id, legacyPhone)).enabledDomains).toEqual(["dating", "friendship"]);
    });

    test("ntwrk member with fallback friendship keeps friendship after joining slop", async () => {
      const c = makeCtx(store);
      const phone = newPhone();
      const person = await c.api.accounts.createPerson(phone, "otp_sms", 26);
      await store.putMembership({
        app: "ntwrk", personId: person.id, memberId: `ntwrk_${person.id}`, state: "active", review: null,
        firstName: "Noa", profile: {}, joinedAt: c.clock.t, leftAt: null,
      });
      expect((await c.api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["friendship"]);
      const slopCookie = await login(c, "slop", phone);
      const joined = await callApi(c, "slop", "POST", "/api/join", {
        firstName: "Noa", age: 26, consent: consentOf("slop"), domains: ["dating"],
      }, slopCookie);
      expect(joined.status).toBe(200);
      expect((await c.api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["dating", "friendship"]);
    });

    test("cross-brand GET and POST /api/me/domains enable lanes without re-joining while /api/me stays app-scoped", async () => {
      const c = makeCtx(store);
      const phone = newPhone();
      const peonCookie = await login(c, "peon", phone);
      expect((await callApi(c, "peon", "POST", "/api/join", {
        firstName: "Taylor", age: 30, homeCity: "sf", consent: consentOf("peon"),
      }, peonCookie)).status).toBe(200);
      const person = (await c.api.accounts.personFor(phone))!;

      const friendsCookie = await login(c, "friends", phone);
      const friendsMe = await callApi(c, "friends", "GET", "/api/me", undefined, friendsCookie);
      expect(friendsMe.status).toBe(200);
      expect(friendsMe.body.membership).toBeNull();

      const crossDomains = await callApi(c, "friends", "GET", "/api/me/domains", undefined, friendsCookie);
      expect(crossDomains.status).toBe(200);
      expect(crossDomains.body).toEqual({
        ok: true,
        hasAccount: true,
        held: false,
        enabledDomains: ["business"],
        availableDomains: ["dating", "friendship", "business"],
      });

      const enableFriends = await callApi(c, "friends", "POST", "/api/me/domains", { enable: ["friendship"] }, friendsCookie);
      expect(enableFriends.status).toBe(200);
      expect(enableFriends.body).toEqual({
        ok: true,
        enabledDomains: ["friendship", "business"],
        availableDomains: ["dating", "friendship", "business"],
        blocked: [],
      });
      expect((await store.getMembership(person.id, "friends"))?.state).toBe("active");
    });

    test("Accounts.leave disables the left app domain while preserving other enabled lanes", async () => {
      const c = makeCtx(store);
      const phone = newPhone();
      const cookie = await login(c, "peon", phone);
      expect((await callApi(c, "peon", "POST", "/api/join", {
        firstName: "Morgan", age: 31, consent: consentOf("peon"), domains: ["business", "friendship"],
      }, cookie)).status).toBe(200);
      const person = (await c.api.accounts.personFor(phone))!;
      expect((await c.api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["friendship", "business"]);

      await c.api.accounts.leave(APPS.peon, { e164: phone, personId: person.id });
      expect((await c.api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["friendship"]);
    });

    test("unchecking all lanes on ntwrk or unchecking the primary lane on slop persists disabled rows without fallback", async () => {
      const pausedApps: AppId[] = [];
      const clock = { t: Date.UTC(2026, 10, 28, 12) };
      const otp = new FakeOtp();
      const api = createPublicApi({
        store,
        otp,
        now: () => clock.t,
        env: { PLATFORM_ENV: "dev" },
        ipOf: req => req.headers.get("x-real-ip") ?? "unknown",
        minStartMs: 0,
        minVerifyMs: 0,
        log: () => {},
        onPausePrimaryMembership: ({ membership }) => { pausedApps.push(membership.app); },
      });
      const c: Ctx = { ip: `198.51.100.${++ipSeq}`, api, store, otp, clock };

      const ntwrkPhone = newPhone();
      await c.api.accounts.invite(APPS.ntwrk, ntwrkPhone);
      const ntwrkCookie = await login(c, "ntwrk", ntwrkPhone);
      const ntwrkJoin = await callApi(c, "ntwrk", "POST", "/api/join", {
        firstName: "NoLanes", age: 29, consent: consentOf("ntwrk"), domains: [],
      }, ntwrkCookie);
      expect(ntwrkJoin.status).toBe(200);
      const ntwrkPerson = (await c.api.accounts.personFor(ntwrkPhone))!;
      expect((await c.api.accounts.memberDomains(ntwrkPerson.id, ntwrkPhone)).enabledDomains).toEqual([]);
      expect((await callApi(c, "ntwrk", "GET", "/api/me/domains", undefined, ntwrkCookie)).body.enabledDomains).toEqual([]);
      expect(pausedApps).toEqual(["ntwrk"]);

      const slopPhone = newPhone();
      const slopCookie = await login(c, "slop", slopPhone);
      const slopJoin = await callApi(c, "slop", "POST", "/api/join", {
        firstName: "FriendsOnly", age: 28, consent: consentOf("slop"), domains: ["friendship"],
      }, slopCookie);
      expect(slopJoin.status).toBe(200);
      const slopPerson = (await c.api.accounts.personFor(slopPhone))!;
      expect((await c.api.accounts.memberDomains(slopPerson.id, slopPhone)).enabledDomains).toEqual(["friendship"]);
      expect((await store.getMembership(slopPerson.id, "slop"))?.state).toBe("active");
      expect((await store.getMembership(slopPerson.id, "friends"))?.state).toBe("active");
      expect(pausedApps).toEqual(["ntwrk", "slop"]);
    });

    test("legacy ntwrk join without domains reconciles missing backing memberships on save without leaving them unprovisioned", async () => {
      const c = makeCtx(store);
      const phone = newPhone();
      await c.api.accounts.invite(APPS.ntwrk, phone);
      const cookie = await login(c, "ntwrk", phone);
      expect((await callApi(c, "ntwrk", "POST", "/api/join", {
        firstName: "LegacyNtwrk", age: 30, consent: consentOf("ntwrk"),
      }, cookie)).status).toBe(200);
      const person = (await c.api.accounts.personFor(phone))!;
      expect((await c.api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["dating", "friendship", "business"]);

      const save = await callApi(c, "ntwrk", "POST", "/api/me/domains", { enable: [], disable: ["business"] }, cookie);
      expect(save.status).toBe(200);
      expect(save.body.enabledDomains).toEqual(["dating", "friendship"]);
      expect((await store.getMembership(person.id, "slop"))?.state).toBe("active");
      expect((await store.getMembership(person.id, "friends"))?.state).toBe("active");
      expect(await store.getMembership(person.id, "peon")).toBeUndefined();
    });

    test("updateMemberDomains never materializes legacy fallback rows for banned/held or minor-restricted accounts", async () => {
      const c = makeCtx(store);

      const bannedPhone = newPhone();
      const bannedPerson = await c.api.accounts.createPerson(bannedPhone, "otp_sms", 27);
      await store.putMembership({
        app: "slop",
        personId: bannedPerson.id,
        memberId: `legacy_banned_${bannedPerson.id}`,
        state: "active",
        review: null,
        firstName: "Banned",
        profile: {},
        joinedAt: c.clock.t,
        leftAt: null,
      });
      await store.ban({
        id: `ban_${bannedPerson.id}`,
        scope: "person",
        personId: bannedPerson.id,
        phoneHash: c.api.accounts.phoneHash(bannedPhone),
        reason: "policy",
        reportId: null,
        bannedBy: "staff",
        at: c.clock.t,
      });
      const bannedRes = await updateMemberDomains({
        store,
        personId: bannedPerson.id,
        enable: ["friendship"],
        now: c.clock.t,
        age: 27,
      });
      expect(bannedRes.blocked).toEqual([{ domain: "friendship", reason: "banned" }]);
      expect(bannedRes.enabledDomains).toEqual([]);
      if (store instanceof PgPeopleStore) {
        expect((await store.sql`select count(*)::int as n from platform.member_domains where person_id = ${bannedPerson.id}::uuid`)[0].n).toBe(0);
      }

      const heldPhone = newPhone();
      const heldPerson = await c.api.accounts.createPerson(heldPhone, "otp_sms", 27);
      await store.putMembership({
        app: "slop",
        personId: heldPerson.id,
        memberId: `legacy_held_${heldPerson.id}`,
        state: "active",
        review: null,
        firstName: "Held",
        profile: {},
        joinedAt: c.clock.t,
        leftAt: null,
      });
      const heldRes = await updateMemberDomains({
        store,
        personId: heldPerson.id,
        enable: ["friendship"],
        held: true,
        now: c.clock.t,
        age: 27,
      });
      expect(heldRes.blocked).toEqual([{ domain: "friendship", reason: "held" }]);
      expect(heldRes.enabledDomains).toEqual([]);
      if (store instanceof PgPeopleStore) {
        expect((await store.sql`select count(*)::int as n from platform.member_domains where person_id = ${heldPerson.id}::uuid`)[0].n).toBe(0);
      }

      const minorPhone = newPhone();
      const minorPerson = await c.api.accounts.createPerson(minorPhone, "otp_sms", 16);
      await store.putMembership({
        app: "slop",
        personId: minorPerson.id,
        memberId: `legacy_minor_${minorPerson.id}`,
        state: "active",
        review: null,
        firstName: "Teen",
        profile: {},
        joinedAt: c.clock.t,
        leftAt: null,
      });
      const minorRes = await updateMemberDomains({
        store,
        personId: minorPerson.id,
        enable: ["friendship"],
        now: c.clock.t,
        age: 16,
      });
      expect(minorRes.enabledDomains).toEqual(["friendship"]);
      const minorRows = await store.listMemberDomains(minorPerson.id);
      expect(minorRows.find(r => r.domain === "dating")).toMatchObject({ enabled: false, source: "age_lowered" });
      expect(minorRows.find(r => r.domain === "friendship")).toMatchObject({ enabled: true });
    });

    test("open person_minor_signals blocks adult-enrolled member from dating, business, workModes, exchangeEnabled, and adult tags", async () => {
      const c = makeCtx(store);
      const phone = newPhone();
      const cookie = await login(c, "friends", phone);
      const joined = await callApi(c, "friends", "POST", "/api/join", {
        firstName: "Jordan",
        age: 26,
        consent: consentOf("friends"),
      }, cookie);
      expect(joined.status).toBe(200);
      const person = await c.api.accounts.personFor(phone);
      expect(person).toBeDefined();

      if (store instanceof MemoryPeopleStore) {
        store.setMinorSignalOpen(person!.id, true);
      } else if (store instanceof PgPeopleStore) {
        await store.sql`insert into platform.person_minor_signals (person_id, at) values (${person!.id}::uuid, now())`;
      }

      const domains = await c.api.accounts.memberDomains(person!.id, phone);
      expect(domains.availableDomains).toEqual(["friendship"]);
      expect(domains.enabledDomains).not.toContain("dating");
      expect(domains.enabledDomains).not.toContain("business");

      expect(await c.api.accounts.setWorkModes(person!.id, { jobsSeeking: true }, phone)).toEqual({
        ok: false,
        error: "under_age",
      });

      const upd = await c.api.accounts.updateDomains({
        personId: person!.id,
        e164: phone,
        enable: ["dating", "business"],
        originBrand: "friends",
        source: "api",
      });
      expect(upd.applied.enabled).toEqual([]);
      expect(upd.blocked).toEqual([
        { domain: "dating", reason: "minor_restricted" },
        { domain: "business", reason: "minor_restricted" },
      ]);
      expect(await store.getMembership(person!.id, "slop")).toBeUndefined();
      expect(await store.getMembership(person!.id, "peon")).toBeUndefined();

      const postWork = await callApi(c, "friends", "POST", "/api/me/domains", { workModes: { jobsSeeking: true } }, cookie);
      expect(postWork.status).toBe(403);
      const postExchange = await callApi(c, "friends", "POST", "/api/me/domains", { exchangeEnabled: true }, cookie);
      expect(postExchange.status).toBe(403);
    });
  });
}

describe("MCP domain surfacing, manage_domains tool, and OpenAI surface gating", () => {
  test("check_status and get_context surface enabled_domains/available_domains and hide dating on non-dating OpenAI surfaces", async () => {
    const env = mcpSetup();
    const personId = await addMember(env, PHONE_A, [{ app: "ntwrk", state: "active" }], 28);
    await env.people.setMemberDomain({ personId, domain: "dating", enabled: true, originBrand: "ntwrk", source: "onboarding", at: env.clock.t });
    await env.people.setMemberDomain({ personId, domain: "friendship", enabled: true, originBrand: "ntwrk", source: "onboarding", at: env.clock.t });
    await env.people.setMemberDomain({ personId, domain: "business", enabled: true, originBrand: "ntwrk", source: "onboarding", at: env.clock.t });
    await env.accounts.recordConsent({ e164: PHONE_A, app: "ntwrk", state: "opted_in", source: "keyword:start", at: env.clock.t });

    const fullConn = await mcpConnect(env, "ntwrk.party", PHONE_A, { scope: "membership:read profile:write" });
    const fullStatus = await mcpCall(env, `${mcpOrigin("ntwrk.party")}/mcp`, "check_status", {}, { token: fullConn.token.access_token });
    expect(fullStatus.body!.result.structuredContent).toMatchObject({
      enabled_domains: ["dating", "friendship", "business"],
      available_domains: ["dating", "friendship", "business"],
    });

    const openAiUrl = `${mcpOrigin("ntwrk.party")}/mcp/openai`;
    const openAiList = await mcpRpc(env, openAiUrl, "tools/list");
    const manageTool = openAiList.body!.result.tools.find((t: any) => t.name === "manage_domains");
    expect(manageTool.inputSchema.properties.enable.items.enum).toEqual(["friendship", "business"]);
    expect(JSON.stringify(manageTool)).not.toMatch(/dating|slop/i);

    const openAiConn = await mcpConnect(env, "ntwrk.party", PHONE_A, { resource: openAiUrl, scope: "membership:read profile:write" });
    const openAiStatus = await mcpCall(env, openAiUrl, "check_status", {}, { token: openAiConn.token.access_token });
    expect(openAiStatus.body!.result.structuredContent).toMatchObject({
      enabled_domains: ["friendship", "business"],
      available_domains: ["friendship", "business"],
    });
    const openAiDatingAttempt = await mcpCall(env, openAiUrl, "manage_domains", { enable: ["dating"] }, { token: openAiConn.token.access_token });
    expect(openAiDatingAttempt.body!.result.isError).toBe(true);
  });

  test("manage_domains requires profile:write and enforces minor restrictions", async () => {
    const env = mcpSetup();
    const teenPhone = "+12125550199";
    await addMember(env, teenPhone, [{ app: "friends", state: "active" }], 16);
    await env.accounts.recordConsent({ e164: teenPhone, app: "friends", state: "opted_in", source: "keyword:start", at: env.clock.t });

    const readOnly = await mcpConnect(env, "friends.help", teenPhone, { scope: "membership:read" });
    const noScope = await mcpCall(env, `${mcpOrigin("friends.help")}/mcp`, "manage_domains", { enable: ["business"] }, { token: readOnly.token.access_token });
    expect(noScope.res.status).toBe(403);

    const writeConn = await mcpConnect(env, "friends.help", teenPhone, { scope: "membership:read profile:write" });
    const blocked = await mcpCall(env, `${mcpOrigin("friends.help")}/mcp`, "manage_domains", { enable: ["dating", "business"] }, { token: writeConn.token.access_token });
    expect(blocked.res.status).toBe(200);
    expect(blocked.body!.result.structuredContent).toMatchObject({
      updated: false,
      enabled_domains: ["friendship"],
      available_domains: ["friendship"],
      blocked: [
        { domain: "dating", reason: "minor_restricted" },
        { domain: "business", reason: "minor_restricted" },
      ],
    });
  });
});
