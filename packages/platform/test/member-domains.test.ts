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
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";

const HOSTS: Record<AppId, string> = {
  ntwrk: "localhost:5101",
  love: "localhost:5102",
  career: "localhost:5103",
  friendship: "localhost:5104",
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

function makeCtx(store: PeopleStore, onForget?: (ctx: { app: { id: AppId } }) => void): Ctx {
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
    onForget,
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
    expect(defaultDomainsForBrand("love", 25)).toEqual(["love"]);
    expect(defaultDomainsForBrand("career", 25)).toEqual(["career"]);
    expect(defaultDomainsForBrand("friendship", 25)).toEqual(["friendship"]);
    expect(defaultDomainsForBrand("ntwrk", 25)).toEqual(["love", "friendship", "career"]);

    expect(defaultDomainsForBrand("love", 16)).toEqual([]);
    expect(defaultDomainsForBrand("career", 16)).toEqual([]);
    expect(defaultDomainsForBrand("friendship", 16)).toEqual(["friendship"]);
    expect(defaultDomainsForBrand("ntwrk", 16)).toEqual(["friendship"]);

    expect(defaultDomainsForBrand("love", 12)).toEqual([]);
    expect(defaultDomainsForBrand("career", 12)).toEqual([]);
    expect(defaultDomainsForBrand("friendship", 12)).toEqual([]);
    expect(defaultDomainsForBrand("ntwrk", 12)).toEqual([]);

    expect(defaultDomainsForBrand("love")).toEqual(["love"]);
    expect(defaultDomainsForBrand("ntwrk")).toEqual(["love", "friendship", "career"]);
  });

  test("availableDomainsForAge enforces adult, teen, under-13, and unknown age rules", () => {
    expect(availableDomainsForAge(28)).toEqual(["love", "friendship", "career"]);
    expect(availableDomainsForAge(18)).toEqual(["love", "friendship", "career"]);
    expect(availableDomainsForAge(17)).toEqual(["friendship"]);
    expect(availableDomainsForAge(13)).toEqual(["friendship"]);
    expect(availableDomainsForAge(12)).toEqual([]);
    expect(availableDomainsForAge(null)).toEqual([]);
    expect(availableDomainsForAge(undefined)).toEqual([]);
  });

  test("parseDomainCommand recognizes enable, disable, list, and aliases while ignoring prose", () => {
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["love"] });
    expect(parseDomainCommand("turn on business")).toEqual({ action: "enable", domains: ["career"] });
    expect(parseDomainCommand("also match me for dating and business")).toEqual({ action: "enable", domains: ["love", "career"] });
    expect(parseDomainCommand("add friendship")).toEqual({ action: "enable", domains: ["friendship"] });
    expect(parseDomainCommand("opt in to hiring and romance")).toEqual({ action: "enable", domains: ["career", "love"] });
    expect(parseDomainCommand("disable dating")).toEqual({ action: "disable", domains: ["love"] });
    expect(parseDomainCommand("turn off business")).toEqual({ action: "disable", domains: ["career"] });
    expect(parseDomainCommand("stop love")).toEqual({ action: "disable", domains: ["love"] });
    expect(parseDomainCommand("my domains")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("what domains am i in?")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("I work at a bank")).toBeNull();
    expect(parseDomainCommand("hello there")).toBeNull();
  });

  test("lookingForDomains maps natural preferences to DomainIds", () => {
    expect(lookingForDomains("friends and dating")).toEqual(["friendship", "love"]);
    expect(lookingForDomains("looking for business and hiring")).toEqual(["career"]);
    expect(lookingForDomains("everything")).toEqual(["friendship", "love", "career"]);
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
      const cookie = await login(c, "friendship", phone);
      const j = await callApi(c, "friendship", "POST", "/api/join", {
        firstName: "Maya", age: 27, consent: consentOf("friendship"),
      }, cookie);
      expect(j.status).toBe(200);

      const me = await callApi(c, "friendship", "GET", "/api/me", undefined, cookie);
      expect(me.status).toBe(200);
      expect(me.body.enabledDomains).toEqual(["friendship"]);
      expect(me.body.availableDomains).toEqual(["love", "friendship", "career"]);

      const ntwrkPhone = newPhone();
      await c.api.accounts.invite(APPS.ntwrk, ntwrkPhone);
      const ntwrkCookie = await login(c, "ntwrk", ntwrkPhone);
      expect((await callApi(c, "ntwrk", "POST", "/api/join", {
        firstName: "Alex", age: 30, consent: consentOf("ntwrk"),
      }, ntwrkCookie)).status).toBe(200);
      const ntwrkMe = await callApi(c, "ntwrk", "GET", "/api/me", undefined, ntwrkCookie);
      expect(ntwrkMe.body.enabledDomains).toEqual(["love", "friendship", "career"]);
    });

    test("a STOP member's refused lanes save returns the stored domains, not empty arrays", async () => {
      const c = makeCtx(store);
      const phone = newPhone();
      const cookie = await login(c, "friendship", phone);
      expect((await callApi(c, "friendship", "POST", "/api/join", {
        firstName: "Ruth", age: 27, consent: consentOf("friendship"),
      }, cookie)).status).toBe(200);
      expect((await callApi(c, "friendship", "POST", "/api/me/stop", {}, cookie)).status).toBe(200);
      const refused = await callApi(c, "friendship", "POST", "/api/me/domains", { enable: ["love"] }, cookie);
      expect(refused.status).toBe(403);
      expect(refused.body.error).toBe("stopped");
      expect(refused.body.enabledDomains).toEqual(["friendship"]);
      expect(refused.body.availableDomains).toEqual(["love", "friendship", "career"]);
    });

    test("mid-lifecycle domain expansion and disabling via POST /api/me/domains provisions/pauses backing memberships", async () => {
      const c = makeCtx(store);
      const phone = newPhone();
      const cookie = await login(c, "friendship", phone);
      expect((await callApi(c, "friendship", "POST", "/api/join", {
        firstName: "Sam", age: 29, consent: consentOf("friendship"),
      }, cookie)).status).toBe(200);
      const person = (await c.api.accounts.personFor(phone))!;

      const bad = await callApi(c, "friendship", "POST", "/api/me/domains", { enable: ["invalid_domain"] }, cookie);
      expect(bad.status).toBe(400);

      const expand = await callApi(c, "friendship", "POST", "/api/me/domains", { enable: ["love", "career"] }, cookie);
      expect(expand.status).toBe(200);
      expect(expand.body).toEqual({
        ok: true,
        enabledDomains: ["love", "friendship", "career"],
        availableDomains: ["love", "friendship", "career"],
        blocked: [],
      });
      expect((await store.getMembership(person.id, "love"))?.state).toBe("active");
      expect((await store.getMembership(person.id, "career"))?.state).toBe("active");

      const disable = await callApi(c, "friendship", "POST", "/api/me/domains", { disable: ["love"] }, cookie);
      expect(disable.status).toBe(200);
      expect(disable.body).toEqual({
        ok: true,
        enabledDomains: ["friendship", "career"],
        availableDomains: ["love", "friendship", "career"],
        blocked: [],
      });
      expect((await store.getMembership(person.id, "love"))?.state).toBe("paused");
      expect((await store.getMembership(person.id, "career"))?.state).toBe("active");
    });

    test("START does not reactivate a membership paused by disabling its domain", async () => {
      if (!(store instanceof PgPeopleStore)) return;
      const c = makeCtx(store);
      const phone = newPhone();
      const cookie = await login(c, "friendship", phone);
      expect((await callApi(c, "friendship", "POST", "/api/join", {
        firstName: "Sam", age: 29, consent: consentOf("friendship"),
      }, cookie)).status).toBe(200);
      const person = (await c.api.accounts.personFor(phone))!;
      expect((await callApi(c, "friendship", "POST", "/api/me/domains", { enable: ["love"] }, cookie)).status).toBe(200);
      expect((await store.getMembership(person.id, "love"))?.state).toBe("active");
      expect((await callApi(c, "friendship", "POST", "/api/me/domains", { disable: ["love"] }, cookie)).status).toBe(200);
      expect((await store.getMembership(person.id, "love"))?.state).toBe("paused");

      const start = await store.recordCarrierStart({
        e164: phone, app: "love", line: null, state: "opted_in",
        source: "keyword:start", wording: "START keyword", ref: "test-start", at: c.clock.t,
      }, c.api.accounts.phoneHash(phone));
      expect(start).toBe("recorded");
      expect((await store.getMembership(person.id, "love"))?.state).toBe("paused");
      expect((await c.api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["friendship"]);
    });

    test("minors are hard-refused on dating/business expansion and ageLowered immediately revokes dating & business", async () => {
      const c = makeCtx(store);
      const teenPhone = newPhone();
      const teenCookie = await login(c, "friendship", teenPhone);
      expect((await callApi(c, "friendship", "POST", "/api/join", {
        firstName: "Riley", age: 16, consent: consentOf("friendship"),
      }, teenCookie)).status).toBe(200);
      const teen = (await c.api.accounts.personFor(teenPhone))!;

      const teenMe = await callApi(c, "friendship", "GET", "/api/me", undefined, teenCookie);
      expect(teenMe.body.enabledDomains).toEqual(["friendship"]);
      expect(teenMe.body.availableDomains).toEqual(["friendship"]);

      const refused = await callApi(c, "friendship", "POST", "/api/me/domains", { enable: ["love", "career"] }, teenCookie);
      expect(refused.status).toBe(403);
      expect(refused.body).toEqual({
        ok: false,
        error: "domain_not_allowed",
        blocked: [
          { domain: "love", reason: "minor_restricted" },
          { domain: "career", reason: "minor_restricted" },
        ],
        enabledDomains: ["friendship"],
        availableDomains: ["friendship"],
      });
      expect(await store.getMembership(teen.id, "love")).toBeUndefined();
      expect(await store.getMembership(teen.id, "career")).toBeUndefined();

      const adultToTeenPhone = newPhone();
      const adultCookie = await login(c, "love", adultToTeenPhone);
      expect((await callApi(c, "love", "POST", "/api/join", {
        firstName: "Jordan", age: 24, consent: consentOf("love"),
      }, adultCookie)).status).toBe(200);
      const person = (await c.api.accounts.personFor(adultToTeenPhone))!;
      const expanded = await updateMemberDomains({
        store,
        personId: person.id,
        enable: ["friendship", "career"],
        originBrand: "love",
        now: c.clock.t,
      });
      expect(expanded.enabledDomains).toEqual(["love", "friendship", "career"]);

      await c.api.accounts.recordAge(adultToTeenPhone, person, 16);
      const afterRows = await store.listMemberDomains(person.id);
      const enabledAfter = afterRows.filter(r => r.enabled).map(r => r.domain);
      expect(enabledAfter).toEqual(["friendship"]);
      const loveRow = afterRows.find(r => r.domain === "love");
      const careerRow = afterRows.find(r => r.domain === "career");
      expect(loveRow?.enabled).toBe(false);
      expect(loveRow?.source).toBe("age_lowered");
      expect(careerRow?.enabled).toBe(false);
      expect(careerRow?.source).toBe("age_lowered");
    });

    test("photos gate allows love and adult ntwrk with dating enabled, while refusing friends, career, and minors", async () => {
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

      expect(await photos.mayTake(person.id, "love")).toBeUndefined();
      expect(await photos.mayTake(person.id, "ntwrk")).toBeUndefined();
      expect(await photos.mayTake(person.id, "friendship")).toBe("app_not_allowed");
      expect(await photos.mayTake(person.id, "career")).toBe("app_not_allowed");

      await updateMemberDomains({ store, personId: person.id, disable: ["love"], now: c.clock.t });
      expect(await photos.mayTake(person.id, "ntwrk")).toBe("app_not_allowed");
    });

    test("unified signup accepts multi-lane opt-in, rejects invalid domains, clamps minors to friendship, and refuses under-13", async () => {
      const c = makeCtx(store);
      const adultPhone = newPhone();
      const adultCookie = await login(c, "career", adultPhone);

      const badDomain = await callApi(c, "career", "POST", "/api/join", {
        firstName: "Devon", age: 29, consent: consentOf("career"), domains: ["not_a_lane"],
      }, adultCookie);
      expect(badDomain.status).toBe(400);
      expect(badDomain.body.error).toBe("invalid_domain");
      expect(await c.api.accounts.personFor(adultPhone)).toBeUndefined();

      const adultJoin = await callApi(c, "career", "POST", "/api/join", {
        firstName: "Devon", age: 29, homeCity: "sf", consent: consentOf("career"), domains: ["career", "friendship"],
      }, adultCookie);
      expect(adultJoin.status).toBe(200);
      const adult = (await c.api.accounts.personFor(adultPhone))!;
      expect((await c.api.accounts.memberDomains(adult.id, adultPhone)).enabledDomains).toEqual(["friendship", "career"]);
      expect((await store.getMembership(adult.id, "career"))?.state).toBe("active");
      expect((await store.getMembership(adult.id, "friendship"))?.state).toBe("active");
      expect(await store.getMembership(adult.id, "love")).toBeUndefined();

      const minorPhone = newPhone();
      const minorCookie = await login(c, "friendship", minorPhone);
      const minorJoin = await callApi(c, "friendship", "POST", "/api/join", {
        firstName: "Skye", age: 16, homeCity: "nyc", consent: consentOf("friendship"), domains: ["love", "career", "friendship"],
      }, minorCookie);
      expect(minorJoin.status).toBe(200);
      const minor = (await c.api.accounts.personFor(minorPhone))!;
      expect(await c.api.accounts.memberDomains(minor.id, minorPhone)).toEqual({
        enabledDomains: ["friendship"],
        availableDomains: ["friendship"],
      });
      expect(await store.getMembership(minor.id, "love")).toBeUndefined();
      expect(await store.getMembership(minor.id, "career")).toBeUndefined();

      const minorLovePhone = newPhone();
      const minorLoveCookie = await login(c, "love", minorLovePhone);
      const minorLoveJoin = await callApi(c, "love", "POST", "/api/join", {
        firstName: "Pat", age: 15, consent: consentOf("love"), domains: ["love", "career"],
      }, minorLoveCookie);
      expect(minorLoveJoin.status).toBe(200);
      const minorLove = (await c.api.accounts.personFor(minorLovePhone))!;
      expect((await c.api.accounts.memberDomains(minorLove.id, minorLovePhone)).enabledDomains).toEqual([]);
      expect(await store.getMembership(minorLove.id, "career")).toBeUndefined();

      const kidPhone = newPhone();
      const kidCookie = await login(c, "friendship", kidPhone);
      const kidJoin = await callApi(c, "friendship", "POST", "/api/join", {
        firstName: "Kid", age: 12, consent: consentOf("friendship"), domains: ["friendship"],
      }, kidCookie);
      expect(kidJoin.status).toBe(400);
      expect(kidJoin.body.error).toBe("under_age");
      expect(await c.api.accounts.personFor(kidPhone)).toBeUndefined();
      const kidCookie2 = await login(c, "friendship", kidPhone);
      const retryAdult = await callApi(c, "friendship", "POST", "/api/join", {
        firstName: "Kid", age: 25, consent: consentOf("friendship"), domains: ["love", "friendship"],
      }, kidCookie2);
      expect(retryAdult.status).toBe(400);
      expect(retryAdult.body.error).toBe("under_age");
    });

    test("disableMemberDomains persists disabled rows for legacy members without member_domains rows", async () => {
      const c = makeCtx(store);
      const legacyPhone = newPhone();
      const legacy = await c.api.accounts.createPerson(legacyPhone, "otp_sms", 26);
      await store.putMembership({
        app: "love",
        personId: legacy.id,
        memberId: `legacy_love_${legacy.id}`,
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
      expect(await store.listMemberDomains(legacy.id)).toMatchObject([{ domain: "love", enabled: true, source: "membership_fallback" }]);
      expect((await c.api.accounts.memberDomains(legacy.id, legacyPhone)).enabledDomains).toEqual(["love"]);

      await c.api.accounts.recordAge(legacyPhone, legacy, 16);
      const rows = await store.listMemberDomains(legacy.id);
      const loveRow = rows.find(r => r.domain === "love");
      expect(loveRow).toMatchObject({ enabled: false, source: "age_lowered" });
      expect((await c.api.accounts.memberDomains(legacy.id, legacyPhone)).enabledDomains).toEqual([]);
    });

    test("legacy member joining another app keeps the fallback-enabled domain", async () => {
      const c = makeCtx(store);
      const legacyPhone = newPhone();
      const legacy = await c.api.accounts.createPerson(legacyPhone, "otp_sms", 26);
      await store.putMembership({
        app: "love",
        personId: legacy.id,
        memberId: `legacy_love_${legacy.id}`,
        state: "active",
        review: null,
        firstName: "Legacy",
        profile: {},
        joinedAt: c.clock.t,
        leftAt: null,
      });
      expect((await c.api.accounts.memberDomains(legacy.id, legacyPhone)).enabledDomains).toEqual(["love"]);
      const friendshipCookie = await login(c, "friendship", legacyPhone);
      const joined = await callApi(c, "friendship", "POST", "/api/join", {
        firstName: "Legacy", age: 26, consent: consentOf("friendship"), domains: ["friendship"],
      }, friendshipCookie);
      expect(joined.status).toBe(200);
      expect((await c.api.accounts.memberDomains(legacy.id, legacyPhone)).enabledDomains).toEqual(["love", "friendship"]);
    });

    test("cross-brand GET and POST /api/me/domains enable lanes without re-joining while /api/me stays app-scoped", async () => {
      const c = makeCtx(store);
      const phone = newPhone();
      const careerCookie = await login(c, "career", phone);
      expect((await callApi(c, "career", "POST", "/api/join", {
        firstName: "Taylor", age: 30, homeCity: "sf", consent: consentOf("career"),
      }, careerCookie)).status).toBe(200);
      const person = (await c.api.accounts.personFor(phone))!;

      const friendshipCookie = await login(c, "friendship", phone);
      const friendshipMe = await callApi(c, "friendship", "GET", "/api/me", undefined, friendshipCookie);
      expect(friendshipMe.status).toBe(200);
      expect(friendshipMe.body.membership).toBeNull();

      const crossDomains = await callApi(c, "friendship", "GET", "/api/me/domains", undefined, friendshipCookie);
      expect(crossDomains.status).toBe(200);
      expect(crossDomains.body).toEqual({
        ok: true,
        hasAccount: true,
        held: false,
        enabledDomains: ["career"],
        availableDomains: ["love", "friendship", "career"],
      });

      const enableFriendship = await callApi(c, "friendship", "POST", "/api/me/domains", { enable: ["friendship"] }, friendshipCookie);
      expect(enableFriendship.status).toBe(200);
      expect(enableFriendship.body).toEqual({
        ok: true,
        enabledDomains: ["friendship", "career"],
        availableDomains: ["love", "friendship", "career"],
        blocked: [],
      });
      expect((await store.getMembership(person.id, "friendship"))?.state).toBe("active");
    });

    test("Accounts.leave disables the left app domain while preserving other enabled lanes", async () => {
      const c = makeCtx(store);
      const phone = newPhone();
      const cookie = await login(c, "career", phone);
      expect((await callApi(c, "career", "POST", "/api/join", {
        firstName: "Morgan", age: 31, consent: consentOf("career"), domains: ["career", "friendship"],
      }, cookie)).status).toBe(200);
      const person = (await c.api.accounts.personFor(phone))!;
      expect((await c.api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["friendship", "career"]);

      await c.api.accounts.leave(APPS.career, { e164: phone, personId: person.id });
      expect((await c.api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["friendship"]);
    });

    test("a delayed leave older than a newer START keeps the membership and its domain (SD-105)", async () => {
      const forgotten: AppId[] = [];
      const c = makeCtx(store, ctx => { forgotten.push(ctx.app.id); });
      const phone = newPhone();
      const cookie = await login(c, "career", phone);
      expect((await callApi(c, "career", "POST", "/api/join", {
        firstName: "Late", age: 31, consent: consentOf("career"), domains: ["career", "friendship"],
      }, cookie)).status).toBe(200);
      const person = (await c.api.accounts.personFor(phone))!;
      const t = c.clock.t;

      await c.api.accounts.recordConsent(
        { e164: phone, app: "career", state: "opted_in", source: "keyword:start", at: t + 4_000 }, person.id);
      expect(await c.api.accounts.leave(APPS.career, { e164: phone, personId: person.id }, { at: t })).toBe(true);

      expect(await c.api.accounts.optedIn("career", phone)).toBe(true);
      expect((await store.getMembership(person.id, "career"))?.state).toBe("active");
      expect((await c.api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["friendship", "career"]);
      expect(forgotten).toEqual([]);

      expect(await c.api.accounts.leave(APPS.career, { e164: phone, personId: person.id }, { at: t + 8_000 })).toBe(true);
      expect(forgotten).toEqual(["career"]);
      expect(await c.api.accounts.optedIn("career", phone)).toBe(false);
      expect((await store.getMembership(person.id, "career"))?.state).toBe("removed");
      expect((await c.api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["friendship"]);
    });

    test("a delayed leave after a global STOP and a newer START keeps the membership (SD-105)", async () => {
      const forgotten: AppId[] = [];
      const c = makeCtx(store, ctx => { forgotten.push(ctx.app.id); });
      const phone = newPhone();
      const cookie = await login(c, "love", phone);
      expect((await callApi(c, "love", "POST", "/api/join", {
        firstName: "Restart", age: 31, consent: consentOf("love"), domains: ["love"],
      }, cookie)).status).toBe(200);
      const person = (await c.api.accounts.personFor(phone))!;
      const t = c.clock.t;

      await c.api.accounts.recordConsent(
        { e164: phone, app: null, state: "opted_out", source: "keyword:stop", at: t + 2_000 }, person.id);
      await c.api.accounts.recordConsent(
        { e164: phone, app: "love", state: "opted_in", source: "keyword:start", at: t + 4_000 }, person.id);
      expect(await c.api.accounts.leave(APPS.love, { e164: phone, personId: person.id }, { at: t + 1_000 })).toBe(true);

      expect(await c.api.accounts.optedIn("love", phone)).toBe(true);
      expect((await store.getMembership(person.id, "love"))?.state).toBe("active");
      expect((await c.api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["love"]);
      expect(forgotten).toEqual([]);
    });

    test("a leave waits for the number lock, so a START recorded under it supersedes the leave (SD-105)", async () => {
      const forgotten: AppId[] = [];
      const c = makeCtx(store, ctx => { forgotten.push(ctx.app.id); });
      const phone = newPhone();
      const cookie = await login(c, "career", phone);
      expect((await callApi(c, "career", "POST", "/api/join", {
        firstName: "Race", age: 31, consent: consentOf("career"), domains: ["career"],
      }, cookie)).status).toBe(200);
      const person = (await c.api.accounts.personFor(phone))!;
      const t = c.clock.t;

      // Hold the same per-number lock a carrier START records under: the leave
      // must not read the ledger or forget until the START is in.
      let leaveSettled = false;
      let leaving!: Promise<boolean>;
      await store.withLock(`join:${phone}`, async () => {
        await c.api.accounts.recordConsent(
          { e164: phone, app: "career", state: "opted_in", source: "keyword:start", at: t + 4_000 }, person.id);
        leaving = c.api.accounts.leave(APPS.career, { e164: phone, personId: person.id }, { at: t })
          .then(ok => { leaveSettled = true; return ok; });
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(leaveSettled).toBe(false);
      });
      expect(await leaving).toBe(true);
      expect(await c.api.accounts.optedIn("career", phone)).toBe(true);
      expect((await store.getMembership(person.id, "career"))?.state).toBe("active");
      expect(forgotten).toEqual([]);
    });

    test("leave verdict is decided in the lock: leave-then-START still reports left (SD-105)", async () => {
      const c = makeCtx(store);
      const phone = newPhone();
      const cookie = await login(c, "career", phone);
      expect((await callApi(c, "career", "POST", "/api/join", {
        firstName: "Order", age: 31, consent: consentOf("career"), domains: ["career"],
      }, cookie)).status).toBe(200);
      const person = (await c.api.accounts.personFor(phone))!;
      const t = c.clock.t;

      // A delayed leave older than a newer START is superseded...
      await c.api.accounts.recordConsent(
        { e164: phone, app: "career", state: "opted_in", source: "keyword:start", at: t + 4_000 }, person.id);
      expect(await c.api.accounts.leaveVerdict(APPS.career, { e164: phone, personId: person.id }, { at: t })).toBe("superseded");

      // ...but a leave that takes effect reports "left" even though a START
      // lands right after it: the caller must still confirm and clean up,
      // which re-reading optedIn after the lock would have swallowed.
      expect(await c.api.accounts.leaveVerdict(APPS.career, { e164: phone, personId: person.id }, { at: t + 8_000 })).toBe("left");
      await c.api.accounts.recordConsent(
        { e164: phone, app: "career", state: "opted_in", source: "keyword:start", at: t + 12_000 }, person.id);
      expect(await c.api.accounts.optedIn("career", phone)).toBe(true);
    });

    test("unchecking all lanes on ntwrk or unchecking the primary lane on love persists disabled rows without fallback", async () => {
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

      const lovePhone = newPhone();
      const loveCookie = await login(c, "love", lovePhone);
      const loveJoin = await callApi(c, "love", "POST", "/api/join", {
        firstName: "FriendshipOnly", age: 28, consent: consentOf("love"), domains: ["friendship"],
      }, loveCookie);
      expect(loveJoin.status).toBe(200);
      const lovePerson = (await c.api.accounts.personFor(lovePhone))!;
      expect((await c.api.accounts.memberDomains(lovePerson.id, lovePhone)).enabledDomains).toEqual(["friendship"]);
      expect((await store.getMembership(lovePerson.id, "love"))?.state).toBe("active");
      expect((await store.getMembership(lovePerson.id, "friendship"))?.state).toBe("active");
      expect(pausedApps).toEqual(["ntwrk", "love"]);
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
      expect((await c.api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["love", "friendship", "career"]);

      const save = await callApi(c, "ntwrk", "POST", "/api/me/domains", { enable: [], disable: ["career"] }, cookie);
      expect(save.status).toBe(200);
      expect(save.body.enabledDomains).toEqual(["love", "friendship"]);
      expect((await store.getMembership(person.id, "love"))?.state).toBe("active");
      expect((await store.getMembership(person.id, "friendship"))?.state).toBe("active");
      expect(await store.getMembership(person.id, "career")).toBeUndefined();
    });

    test("updateMemberDomains never materializes legacy fallback rows for banned/held or minor-restricted accounts", async () => {
      const c = makeCtx(store);

      const bannedPhone = newPhone();
      const bannedPerson = await c.api.accounts.createPerson(bannedPhone, "otp_sms", 27);
      await store.putMembership({
        app: "love",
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
        app: "love",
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
        app: "love",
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
      expect(minorRows.find(r => r.domain === "love")).toMatchObject({ enabled: false, source: "age_lowered" });
      expect(minorRows.find(r => r.domain === "friendship")).toMatchObject({ enabled: true });
    });

    test("open person_minor_signals blocks adult-enrolled member from love, career, workModes, exchangeEnabled, and adult tags", async () => {
      const c = makeCtx(store);
      const phone = newPhone();
      const cookie = await login(c, "friendship", phone);
      const joined = await callApi(c, "friendship", "POST", "/api/join", {
        firstName: "Jordan",
        age: 26,
        consent: consentOf("friendship"),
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
      expect(domains.enabledDomains).not.toContain("love");
      expect(domains.enabledDomains).not.toContain("career");

      expect(await c.api.accounts.setWorkModes(person!.id, { jobsSeeking: true }, phone)).toEqual({
        ok: false,
        error: "under_age",
      });

      const upd = await c.api.accounts.updateDomains({
        personId: person!.id,
        e164: phone,
        enable: ["love", "career"],
        originBrand: "friendship",
        source: "api",
      });
      expect(upd.applied.enabled).toEqual([]);
      expect(upd.blocked).toEqual([
        { domain: "love", reason: "minor_restricted" },
        { domain: "career", reason: "minor_restricted" },
      ]);
      expect(await store.getMembership(person!.id, "love")).toBeUndefined();
      expect(await store.getMembership(person!.id, "career")).toBeUndefined();

      const postWork = await callApi(c, "friendship", "POST", "/api/me/domains", { workModes: { jobsSeeking: true } }, cookie);
      expect(postWork.status).toBe(403);
      const postExchange = await callApi(c, "friendship", "POST", "/api/me/domains", { exchangeEnabled: true }, cookie);
      expect(postExchange.status).toBe(403);
    });
  });
}

describe("MCP domain surfacing, manage_domains tool, and OpenAI surface gating", () => {
  test("check_status and get_context surface enabled_domains/available_domains and hide love on non-love OpenAI surfaces", async () => {
    const env = mcpSetup();
    const personId = await addMember(env, PHONE_A, [{ app: "ntwrk", state: "active" }], 28);
    await env.people.setMemberDomain({ personId, domain: "love", enabled: true, originBrand: "ntwrk", source: "onboarding", at: env.clock.t });
    await env.people.setMemberDomain({ personId, domain: "friendship", enabled: true, originBrand: "ntwrk", source: "onboarding", at: env.clock.t });
    await env.people.setMemberDomain({ personId, domain: "career", enabled: true, originBrand: "ntwrk", source: "onboarding", at: env.clock.t });
    await env.accounts.recordConsent({ e164: PHONE_A, app: "ntwrk", state: "opted_in", source: "keyword:start", at: env.clock.t });

    const fullConn = await mcpConnect(env, "ntwrk.party", PHONE_A, { scope: "membership:read profile:write" });
    const fullStatus = await mcpCall(env, `${mcpOrigin("ntwrk.party")}/mcp`, "check_status", {}, { token: fullConn.token.access_token });
    expect(fullStatus.body!.result.structuredContent).toMatchObject({
      enabled_domains: ["love", "friendship", "career"],
      available_domains: ["love", "friendship", "career"],
    });

    const openAiUrl = `${mcpOrigin("ntwrk.party")}/mcp/openai`;
    const openAiList = await mcpRpc(env, openAiUrl, "tools/list");
    const manageTool = openAiList.body!.result.tools.find((t: any) => t.name === "manage_domains");
    expect(manageTool.inputSchema.properties.enable.items.enum).toEqual(["friendship", "career"]);
    expect(JSON.stringify(manageTool)).not.toMatch(/dating|slop/i);

    const openAiConn = await mcpConnect(env, "ntwrk.party", PHONE_A, { resource: openAiUrl, scope: "membership:read profile:write" });
    const openAiStatus = await mcpCall(env, openAiUrl, "check_status", {}, { token: openAiConn.token.access_token });
    expect(openAiStatus.body!.result.structuredContent).toMatchObject({
      enabled_domains: ["friendship", "career"],
      available_domains: ["friendship", "career"],
    });
    const openAiLoveAttempt = await mcpCall(env, openAiUrl, "manage_domains", { enable: ["love"] }, { token: openAiConn.token.access_token });
    expect(openAiLoveAttempt.body!.result.isError).toBe(true);
  });

  test("manage_domains requires profile:write and enforces minor restrictions", async () => {
    const env = mcpSetup();
    const teenPhone = "+12125550199";
    await addMember(env, teenPhone, [{ app: "friendship", state: "active" }], 16);
    await env.accounts.recordConsent({ e164: teenPhone, app: "friendship", state: "opted_in", source: "keyword:start", at: env.clock.t });

    const readOnly = await mcpConnect(env, "friends.help", teenPhone, { scope: "membership:read" });
    const noScope = await mcpCall(env, `${mcpOrigin("friends.help")}/mcp`, "manage_domains", { enable: ["career"] }, { token: readOnly.token.access_token });
    expect(noScope.res.status).toBe(403);

    const writeConn = await mcpConnect(env, "friends.help", teenPhone, { scope: "membership:read profile:write" });
    const blocked = await mcpCall(env, `${mcpOrigin("friends.help")}/mcp`, "manage_domains", { enable: ["love", "career"] }, { token: writeConn.token.access_token });
    expect(blocked.res.status).toBe(200);
    expect(blocked.body!.result.structuredContent).toMatchObject({
      updated: false,
      enabled_domains: ["friendship"],
      available_domains: ["friendship"],
      blocked: [
        { domain: "love", reason: "minor_restricted" },
        { domain: "career", reason: "minor_restricted" },
      ],
    });
  });
});
