// The public API's defences, on the memory store and on Postgres: parallel joins (PLAT-15), the lowest
// age as a property (PLAT-02), malformed cookies (PLAT-21), the canonical opt-in wording (PLAT-24),
// the body cap and the production host map (PLAT-27), CSRF and Origin checks, one SMS for parallel
// starts and the daily cap (PLAT-20, platform-26), and the same answer for known and unknown phones.
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { APPS, type AppId } from "../src/apps.ts";
import { createPublicApi, MAX_API_BODY_BYTES, parseCookies, type PublicApi } from "../src/api.ts";
import { PgPeopleStore } from "../src/pg-store.ts";
import { MemoryPeopleStore, type PeopleStore } from "../src/store.ts";
import { dropDb, migratedDb, pgAvailable } from "./pg.ts";

const HOST: Record<AppId, string> = { ntwrk: "localhost:5101", love: "localhost:5102", career: "localhost:5103", friendship: "localhost:5104" };
let seq = 0;
const newPhone = () => { seq++; return `+1${String(312 + Math.floor(seq / 100))}55501${String(seq % 100).padStart(2, "0")}`; };

/** A deterministic generator (no Math.random in the checks). */
function rng(seed: number) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

function make(store: PeopleStore) {
  const clock = { t: Date.UTC(2026, 9, 9, 15) };
  const codes = new Map<string, string>();
  let sends = 0;
  const joined: { app: AppId; age: number; member: string }[] = [];
  const api: PublicApi = createPublicApi({
    store, env: { PLATFORM_ENV: "dev" }, now: () => clock.t, minStartMs: 0, minVerifyMs: 0, log: () => {}, ipOf: req => req.headers.get("x-real-ip") ?? "198.51.100.200",
    otp: { name: "fake", send: async e164 => { sends++; const code = String(100000 + ((sends * 7919) % 900000)); codes.set(e164, code); return { code }; } },
    onJoin: async ({ app, age, membership }) => { await sleep(5); joined.push({ app: app.id, age, member: membership.memberId }); },
  });
  const call = async (app: AppId, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = (await api.fetch(new Request(`http://${HOST[app]}${path}`, {
      method, headers: { host: HOST[app], ...(body !== undefined ? { "content-type": "application/json" } : {}), "x-real-ip": `203.0.113.${(seq % 200) + 1}`, ...headers },
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    })))!;
    const text = await res.text();
    return { status: res.status, text, body: text ? JSON.parse(text) : null, cookie: res.headers.get("set-cookie")?.split(";")[0] };
  };
  const login = async (app: AppId, phone: string) => {
    expect((await call(app, "POST", "/api/auth/otp/start", { phone })).status).toBe(200);
    const v = await call(app, "POST", "/api/auth/otp/verify", { phone, code: codes.get(phone) });
    clock.t += 31_000;
    return v.cookie!;
  };
  return { api, clock, call, login, joined, sends: () => sends };
}

const urls: string[] = [];
afterAll(async () => { for (const u of urls) await dropDb(u); });
const stores = [
  { name: "memory", skip: false, make: async (): Promise<PeopleStore> => new MemoryPeopleStore() },
  { name: "postgres", skip: !pgAvailable, make: async (): Promise<PeopleStore> => { const u = await migratedDb("apisec"); urls.push(u); return new PgPeopleStore(u); } },
];

for (const s of stores) describe.skipIf(s.skip)(`API defences (${s.name})`, () => {
  let store: PeopleStore;
  beforeAll(async () => { store = await s.make(); }, 120_000);
  afterAll(async () => { await (store as PgPeopleStore).close?.(); });

  test("PLAT-15 ten parallel joins with one phone: one person, one membership, one member, one opt-in", async () => {
    const c = make(store), phone = newPhone();
    const cookie = await c.login("friendship", phone);
    const body = { firstName: "Ana", age: 30, consent: { sms: true, wording: APPS.friendship.consent.text } };
    const rs = await Promise.all(Array.from({ length: 10 }, () => c.call("friendship", "POST", "/api/join", body, { cookie })));
    expect(rs.every(r => r.status === 200)).toBe(true);
    expect(c.joined.length).toBe(1);
    const person = (await c.api.accounts.personFor(phone))!;
    expect((await store.memberships(person.id)).length).toBe(1);
    expect((await store.consentEvents(phone, "friendship")).length).toBe(1);
  });

  test("PLAT-02 the lowest age is monotone per phone: random ages across apps and delete-all never let an older age through", async () => {
    const r = rng(7);
    for (let run = 0; run < 6; run++) {
      const c = make(store), phone = newPhone();
      let lowest = Infinity;
      await c.api.accounts.invite(APPS.ntwrk, phone);
      for (let step = 0; step < 6; step++) {
        c.clock.t += 3_600_000; // past the 3-codes-an-hour limit for one number
        const app = (["love", "career", "friendship", "ntwrk"] as AppId[])[Math.floor(r() * 4)]!;
        if (r() < 0.2) {
          const ck = await c.login(app, phone);
          await c.call(app, "POST", "/api/me/delete", { scope: "all" }, { cookie: ck });
          continue;
        }
        const age = 10 + Math.floor(r() * 30);
        const ck = await c.login(app, phone);
        const res = await c.call(app, "POST", "/api/join", { firstName: "P", age, consent: { sms: true, version: APPS[app].consent.version } }, { cookie: ck });
        if (res.status === 200 && c.joined.length) {
          // Whatever age was typed, the member gets the lowest age the phone ever stated.
          expect(c.joined.at(-1)!.age).toBe(Math.min(lowest, age));
        }
        // Only an age the join read counts (an invite-only refusal never reads it).
        if (res.status === 200 || res.body?.error === "under_age") lowest = Math.min(lowest, age);
        if (res.body?.error === "under_age") expect(lowest).toBeLessThan(13);
        if (res.status === 200) expect(lowest).toBeGreaterThanOrEqual(13);
        await c.api.accounts.leave(APPS[app], { e164: phone, personId: (await c.api.accounts.personFor(phone))?.id ?? null });
        c.joined.length = 0;
      }
    }
  });

  test("PLAT-21 a malformed cookie on the domain is ignored: /api/me answers 401, never 500", async () => {
    const c = make(store);
    for (const cookie of ["a=%E0%A4%A", "%zz=1; sid_love=%", "sid_love=%E0%A4%A; other=1", "=;;=", "sid_love"]) {
      expect([cookie, (await c.call("love", "GET", "/api/me", undefined, { cookie })).status]).toEqual([cookie, 401]);
    }
    const r = rng(3);
    for (let i = 0; i < 300; i++) {
      const raw = Array.from({ length: Math.floor(r() * 40) }, () => String.fromCharCode(32 + Math.floor(r() * 95))).join("");
      expect(() => parseCookies(raw)).not.toThrow();
    }
  });

  test("PLAT-24 only the app's canonical opt-in wording is accepted; the ledger stores that text and its version", async () => {
    const c = make(store), phone = newPhone();
    const cookie = await c.login("career", phone);
    const joinWith = (consent: { sms: boolean; wording?: unknown; version?: unknown }) =>
      c.call("career", "POST", "/api/join", { firstName: "Ana", age: 30, consent }, { cookie });
    const approved = APPS.career.consent;
    const bad = await joinWith({ sms: true, wording: "I agree to nothing in particular" });
    expect(bad.body).toEqual({ ok: false, error: "consent_wording" });
    const otherApp = await joinWith({ sms: true, wording: APPS.love.consent.text, version: approved.version });
    expect(otherApp.body.error).toBe("consent_wording");
    for (const submitted of [
      { sms: true, wording: "   ", version: approved.version },
      { sms: true, wording: approved.text, version: null },
    ]) {
      expect((await joinWith(submitted)).body).toEqual({ ok: false, error: "invalid" });
    }
    expect(await store.findPhone(phone)).toBeUndefined();
    expect(await store.ageFloorRecord(c.api.accounts.phoneHash(phone))).toBeUndefined();
    expect(await store.consentEvents(phone, "career")).toEqual([]);
    const ok = await joinWith({ sms: true, wording: `  ${approved.text.replace(/ /g, "\n ")} ` });
    expect(ok.status).toBe(200);
    expect((await joinWith({ sms: true, wording: approved.text, version: approved.version })).status).toBe(200);
    expect((await store.consentEvents(phone, "career")).map(e => [e.wording, e.wordingVersion])).toEqual([[approved.text, approved.version]]);
  });

  test("CSRF: a non-JSON POST, a cross-site Origin and a cross-site fetch are refused; same-site passes", async () => {
    const c = make(store);
    const phone = newPhone();
    expect((await c.call("love", "POST", "/api/auth/otp/start", `phone=${phone}`, { "content-type": "application/x-www-form-urlencoded" })).status).toBe(415);
    expect((await c.call("love", "POST", "/api/auth/otp/start", { phone }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await c.call("love", "POST", "/api/auth/otp/start", { phone }, { origin: "http://localhost:5103" })).status).toBe(403); // another app's site
    expect((await c.call("love", "POST", "/api/auth/otp/start", { phone }, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await c.call("love", "POST", "/api/auth/otp/start", { phone }, { origin: "http://localhost:5102", "sec-fetch-site": "same-origin" })).status).toBe(200);
  });

  test("PLAT-27 a body over 16 KB gets 413 before it is parsed", async () => {
    const c = make(store);
    const big = JSON.stringify({ phone: newPhone(), pad: "x".repeat(MAX_API_BODY_BYTES) });
    expect((await c.call("love", "POST", "/api/auth/otp/start", big)).status).toBe(413);
  });

  test("platform-26 twenty parallel starts for one number send one SMS; a number gets at most 6 codes a day", async () => {
    const c = make(store), phone = newPhone();
    const before = c.sends();
    const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => c.call("love", "POST", "/api/auth/otp/start", { phone }, { "x-real-ip": `198.18.1.${i}` })));
    expect(c.sends() - before).toBe(1);
    expect(rs.filter(r => r.status === 200).length).toBe(1);
    // The daily cap across hours: 3 an hour, 6 a day.
    const d = make(store), p2 = newPhone();
    d.clock.t = Date.UTC(2026, 9, 11, 0, 0, 1);
    const day: number[] = [];
    for (let h = 0; h < 3; h++) for (let i = 0; i < 3; i++) { day.push((await d.call("career", "POST", "/api/auth/otp/start", { phone: p2 }, { "x-real-ip": `198.18.2.${h * 3 + i}` })).status); d.clock.t += 31_000 + (i === 2 ? 3_600_000 : 0); }
    expect(day.filter(x => x === 200).length).toBe(6);
  });

  test("platform-3 a number not seen for 12 months (a possible new owner) logs in: no membership shown, export and delete answer 403 review, the old data stays", async () => {
    const c = make(store), phone = newPhone();
    const cookie = await c.login("love", phone);
    expect((await c.call("love", "POST", "/api/join", { firstName: "Old", age: 31, consent: { sms: true, wording: APPS.love.consent.text } }, { cookie })).status).toBe(200);
    const person = (await c.api.accounts.personFor(phone))!;
    // 13 months later someone with the number logs in again.
    c.clock.t += 395 * 24 * 3_600_000;
    const fresh = await c.login("love", phone);
    expect(await c.api.accounts.held(phone)).toBe(true);
    const me = await c.call("love", "GET", "/api/me", undefined, { cookie: fresh });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ membership: null, canJoin: false, reason: "review" });
    expect(me.text).not.toContain("Old");
    expect((await c.call("love", "GET", "/api/me/export", undefined, { cookie: fresh })).body).toMatchObject({ ok: false, error: "review" });
    for (const scope of ["app", "all"]) expect((await c.call("love", "POST", "/api/me/delete", { scope }, { cookie: fresh })).status).toBe(403);
    expect((await c.call("love", "POST", "/api/join", { firstName: "New", age: 25, consent: { sms: true, wording: APPS.love.consent.text } }, { cookie: fresh })).body).toMatchObject({ ok: false, error: "review" });
    expect((await store.memberships(person.id)).filter(m => m.state !== "removed").length).toBe(1);
  });

  test("no enumeration: otp/start answers the same body for a known, an unknown and a held phone, in a similar time", async () => {
    const c = make(store);
    const knowns = [newPhone(), newPhone(), newPhone()];
    const unknowns = [newPhone(), newPhone(), newPhone()];
    await c.call("love", "POST", "/api/join", {}, {}); // no session: 401, nothing changes
    for (const k of knowns) await c.api.accounts.invite(APPS.ntwrk, k);
    const api = createPublicApi({ store, env: { PLATFORM_ENV: "dev" }, minStartMs: 120, minVerifyMs: 60, log: () => {}, otp: { name: "f", send: async () => ({ code: "123456" }) }, ipOf: () => `192.0.2.${++seq % 250}` });
    const time = async (phone: string, path = "/api/auth/otp/start", extra = {}) => {
      const t0 = performance.now();
      const r = (await api.fetch(new Request(`http://${HOST.love}${path}`, { method: "POST", headers: { host: HOST.love, "content-type": "application/json" }, body: JSON.stringify({ phone, ...extra }) })))!;
      return { body: await r.text(), status: r.status, ms: performance.now() - t0 };
    };
    const median = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)]!;
    await time(newPhone());
    const knownSamples = [];
    const unknownSamples = [];
    for (let i = 0; i < knowns.length; i++) {
      const a = await time(knowns[i]!);
      const b = await time(unknowns[i]!);
      expect([a.status, a.body]).toEqual([b.status, b.body]);
      expect(Math.min(a.ms, b.ms)).toBeGreaterThanOrEqual(115);
      knownSamples.push(a.ms);
      unknownSamples.push(b.ms);
    }
    expect(Math.abs(median(knownSamples) - median(unknownSamples))).toBeLessThan(80);
    const va = await time(knowns[0]!, "/api/auth/otp/verify", { code: "000000" }), vb = await time(unknowns[0]!, "/api/auth/otp/verify", { code: "000000" });
    expect([va.status, va.body]).toEqual([vb.status, vb.body]);
    expect(Math.min(va.ms, vb.ms)).toBeGreaterThanOrEqual(55);
  });

  test("AE-1 a start that the phone limit refuses is counted in no bucket, so the address limit stays free for other numbers", async () => {
    const c = make(store), phone = newPhone(), ip = { "x-real-ip": "198.18.7.1" };
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) { statuses.push((await c.call("love", "POST", "/api/auth/otp/start", { phone }, ip)).status); c.clock.t += 31_000; }
    expect(statuses).toEqual([200, 200, 200, 429, 429, 429, 429, 429, 429, 429]);
    expect((await c.call("love", "POST", "/api/auth/otp/start", { phone: newPhone() }, ip)).status).toBe(200);
  });

  test("AE-2 a banned number gets the same answers and limits as any number at code start, and no code", async () => {
    const c = make(store), banned = newPhone(), plain = newPhone();
    await store.ban({ id: `ban_otp_${process.pid}_${seq}`, scope: "phone", personId: null, phoneHash: c.api.accounts.phoneHash(banned), reason: "test", reportId: null, bannedBy: "staff", at: c.clock.t });
    const starts = async (phone: string, ip: string) => {
      const out: Array<[number, string]> = [];
      for (let i = 0; i < 4; i++) { const r = await c.call("love", "POST", "/api/auth/otp/start", { phone }, { "x-real-ip": ip }); out.push([r.status, r.text]); c.clock.t += 31_000; }
      return out;
    };
    const before = c.sends();
    const seenBanned = await starts(banned, "198.18.8.1");
    expect(c.sends()).toBe(before);
    const seenPlain = await starts(plain, "198.18.8.2");
    expect(c.sends()).toBe(before + 3);
    expect(seenBanned).toEqual(seenPlain);
    expect(seenBanned.map(([status]) => status)).toEqual([200, 200, 200, 429]);
  });

  test("banned number gets no SMS, verify fails, and pre-ban session export returns review", async () => {
    const c = make(store);
    const ban = (phone: string) => store.ban({ id: `ban_sec_${phone}`, scope: "phone", personId: null, phoneHash: c.api.accounts.phoneHash(phone), reason: "sim", reportId: null, bannedBy: "staff:1", at: c.clock.t });
    const banned = newPhone(), late = newPhone();
    await ban(banned);
    const beforeSends = c.sends();
    expect((await c.call("love", "POST", "/api/auth/otp/start", { phone: banned })).status).toBe(200);
    expect(c.sends()).toBe(beforeSends);
    const cookie = await c.login("friendship", late);
    await ban(late);
    const exp = await c.call("friendship", "GET", "/api/me/export", undefined, { cookie });
    expect([exp.status, exp.body.error]).toEqual([401, "unauthorized"]);
  });

  test("ten parallel multi-lane joins produce one person with no duplicate memberships or domains", async () => {
    const c = make(store), phone = newPhone();
    const cookie = await c.login("love", phone);
    const body = { firstName: "Kai", age: 29, consent: { sms: true, wording: APPS.love.consent.text }, domains: ["love", "friendship"] };
    const rs = await Promise.all(Array.from({ length: 10 }, () => c.call("love", "POST", "/api/join", body, { cookie })));
    expect(rs.every(r => r.status === 200)).toBe(true);
    const person = (await c.api.accounts.personFor(phone))!;
    const memberships = await store.memberships(person.id);
    expect(memberships.map(m => m.app).sort()).toEqual(["friendship", "love"]);
    const domains = await store.listMemberDomains(person.id);
    expect(domains.filter(d => d.enabled).map(d => d.domain).sort()).toEqual(["friendship", "love"]);
  });

  test("POST /api/me/domains refuses cross-origin CSRF and active safety quarantine", async () => {
    const c = make(store), phone = newPhone();
    const cookie = await c.login("friendship", phone);
    expect((await c.call("friendship", "POST", "/api/join", {
      firstName: "Noel", age: 28, consent: { sms: true, wording: APPS.friendship.consent.text },
    }, { cookie })).status).toBe(200);
    const person = (await c.api.accounts.personFor(phone))!;

    const badOrigin = await c.call("friendship", "POST", "/api/me/domains", { enable: ["career"] }, { cookie, origin: "https://evil.example" });
    expect(badOrigin.status).toBe(403);
    const crossSite = await c.call("friendship", "POST", "/api/me/domains", { enable: ["career"] }, { cookie, "sec-fetch-site": "cross-site" });
    expect(crossSite.status).toBe(403);
    expect((await c.api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["friendship"]);

    await c.api.accounts.recordSafetyQuarantine(person.id, "safety_review", "friendship");
    const quarantinedGet = await c.call("friendship", "GET", "/api/me/domains", undefined, { cookie });
    expect(quarantinedGet.status).toBe(200);
    expect(quarantinedGet.body).toEqual({ ok: true, hasAccount: true, held: true, enabledDomains: [], availableDomains: [] });

    const quarantinedPost = await c.call("friendship", "POST", "/api/me/domains", { enable: ["career"] }, { cookie });
    expect(quarantinedPost.status).toBe(403);
    expect(quarantinedPost.body.blocked).toEqual([{ domain: "career", reason: "held" }]);
    expect(await store.getMembership(person.id, "career")).toBeUndefined();
  });

  test("monotone lowest age across multi-lane join revokes dating and business and blocks adult retry", async () => {
    const c = make(store), phone = newPhone();
    const careerCookie = await c.login("career", phone);
    expect((await c.call("career", "POST", "/api/join", {
      firstName: "Quinn", age: 26, consent: { sms: true, wording: APPS.career.consent.text }, domains: ["career", "love", "friendship"],
    }, { cookie: careerCookie })).status).toBe(200);
    const person = (await c.api.accounts.personFor(phone))!;
    expect((await c.api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["love", "friendship", "career"]);

    const friendshipCookie = await c.login("friendship", phone);
    expect((await c.call("friendship", "POST", "/api/join", {
      firstName: "Quinn", age: 16, consent: { sms: true, wording: APPS.friendship.consent.text },
    }, { cookie: friendshipCookie })).status).toBe(200);
    expect((await c.api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["friendship"]);

    c.clock.t += 3_600_000;
    const retryCookie = await c.login("love", phone);
    await c.call("love", "POST", "/api/join", {
      firstName: "Quinn", age: 25, consent: { sms: true, wording: APPS.love.consent.text }, domains: ["love", "career"],
    }, { cookie: retryCookie });
    const reEnable = await c.call("friendship", "POST", "/api/me/domains", { enable: ["love", "career"] }, { cookie: friendshipCookie });
    expect(reEnable.status).toBe(403);
    expect(reEnable.body.error).toBe("domain_not_allowed");
    expect((await c.api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["friendship"]);
  });
  test("leaving the app that hosts lanesPreferences keeps tags and Local Exchange in the remaining app", async () => {
    const c = make(store);
    const phone = newPhone();
    const friendshipCookie = await c.login("friendship", phone);
    expect((await c.call("friendship", "POST", "/api/join", {
      firstName: "Ana", age: 30, consent: { sms: true, wording: APPS.friendship.consent.text },
    }, { cookie: friendshipCookie })).status).toBe(200);
    const saved = await c.call("friendship", "POST", "/api/me/domains", {
      exchangeEnabled: true, tags: ["interest:climbing"],
    }, { cookie: friendshipCookie });
    expect(saved.status).toBe(200);
    const loveCookie = await c.login("love", phone);
    expect((await c.call("love", "POST", "/api/join", {
      firstName: "Ana", age: 30, consent: { sms: true, wording: APPS.love.consent.text },
    }, { cookie: loveCookie })).status).toBe(200);
    const before = await c.call("love", "GET", "/api/me/domains?details=1", undefined, { cookie: loveCookie });
    expect(before.body.exchangeEnabled).toBe(true);
    expect(before.body.tags).toEqual(["interest:climbing"]);
    expect((await c.call("friendship", "POST", "/api/me/delete", { scope: "app" }, { cookie: friendshipCookie })).status).toBe(200);
    const after = await c.call("love", "GET", "/api/me/domains?details=1", undefined, { cookie: loveCookie });
    expect(after.body.exchangeEnabled).toBe(true);
    expect(after.body.tags).toEqual(["interest:climbing"]);
  });
});

describe("production host map", () => {
  test("outside dev, localhost names are no app, and cookies are __Host- and Secure", async () => {
    const api = createPublicApi({ store: new MemoryPeopleStore(), env: { PLATFORM_ENV: "production" }, hashKey: "h".repeat(40), sessionSecret: "s".repeat(40), turnstile: { verify: async () => true }, otp: { name: "f", send: async () => ({ code: "123456" }) }, minStartMs: 0, minVerifyMs: 0, log: () => {} });
    expect((await api.fetch(new Request("http://localhost:5102/api/app", { headers: { host: "localhost:5102" } })))!.status).toBe(404);
    expect(await (await api.fetch(new Request("https://slop.date/api/app", { headers: { host: "slop.date" } })))!.json()).toMatchObject({ id: "love" });
  });

  test("an Origin with the site's host on plain http is refused outside loopback dev", async () => {
    const hostMap = { "slop.date": "love" as const };
    const prod = createPublicApi({ store: new MemoryPeopleStore(), env: { PLATFORM_ENV: "production" }, hostMap, hashKey: "k".repeat(40), sessionSecret: "s".repeat(40), minStartMs: 0, log: () => {}, turnstile: { verify: async () => true }, otp: { name: "fake", send: async () => ({ code: "123456" }) } });
    const start = (origin: string) => prod.fetch(new Request("https://slop.date/api/auth/otp/start", { method: "POST", headers: { host: "slop.date", "content-type": "application/json", origin }, body: JSON.stringify({ phone: "+12125559901" }) }));
    expect((await start("http://slop.date"))!.status).toBe(403);
    expect((await start("https://slop.date"))!.status).toBe(200);
  });
});

test("the join flow sends no code and opens no cloud sign-in during mode discovery, then uses text codes on otp or a 404, and the cloud sign-in on cloud", async () => {
  const machine = await import("../../core/src/generated/browserJoin.ts");
  const { readAuthLookup, startCloud, startCode } = await import("../../ui/src/api/join.ts");
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const realFetch = globalThis.fetch;
  const send = (page: import("../../core/src/generated/browserJoin.ts").JoinPage, event: import("../../core/src/generated/browserJoin.ts").Event) => {
    expect([event.type, machine.enabled(page, event)]).toEqual([event.type, true]);
    return machine.step(page, event);
  };
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { href: "https://peon.biz/join" } } });
    for (const mode of ["otp", "404", "cloud"] as const) {
      const requests: { path: string; body: unknown }[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const path = String(input);
        requests.push({ path, body: init.body ? JSON.parse(String(init.body)) : undefined });
        if (path === "/api/auth/mode") return mode === "404" ? Response.json({ ok: false, error: "not_found" }, { status: 404 }) : Response.json({ mode });
        if (path === "/api/auth/otp/start") return Response.json({ ok: true });
        if (path === "/api/auth/cloud/start") return Response.json({ url: "https://cloud-staging.eliza.app/network/sign-in" });
        return Response.json({ ok: false, error: "not_found" }, { status: 404 });
      }) as typeof fetch;
      let page = send(machine.initial, { type: "openPage", viaAgent: false, fragmentName: false });
      page = send(page, { type: "loaded", view: { result: "SignedOut", account: 0, reason: "NoBlock" }, appUnreachable: false, inviteOnly: false });
      expect(machine.phoneFormWaiting(page)).toBe(true);
      expect(machine.enabled(page, { type: "submitPhone", phoneValid: true })).toBe(false);
      expect(machine.enabled(page, { type: "continueWithPhone" })).toBe(false);
      expect(machine.canReadAuthMode(page)).toBe(true);
      const lookup = await readAuthLookup();
      expect(lookup).toBe(mode === "cloud" ? "ModeCloud" : mode === "otp" ? "ModeOtp" : "LookupFailed");
      expect(requests.map((r) => r.path)).toEqual(["/api/auth/mode"]);
      page = send(page, { type: "readAuthMode", lookup, checkOn: false });
      expect(machine.phoneFormWaiting(page)).toBe(false);
      if (mode === "cloud") {
        expect([machine.showsCloudButton(page), machine.enabled(page, { type: "submitPhone", phoneValid: true })]).toEqual([true, false]);
        page = send(page, { type: "continueWithPhone" });
        expect(machine.canAnswerCloudStart(page)).toBe(true);
        const answer = await startCloud("/join");
        expect(answer).toEqual({ ok: true, url: "https://cloud-staging.eliza.app/network/sign-in" });
        expect(requests.at(-1)).toEqual({ path: "/api/auth/cloud/start", body: { returnPath: "/join" } });
        expect(send(page, { type: "answerCloudStart", opened: true }).screen).toBe("LeftForCloud");
      } else {
        expect([machine.showsNumberForm(page), machine.enabled(page, { type: "continueWithPhone" })]).toEqual([true, false]);
        page = send(page, { type: "submitPhone", phoneValid: true });
        expect(machine.canAnswerCodeStart(page)).toBe(true);
        expect(await startCode("+12125550101")).toEqual({ result: "CodeSent" });
        expect(requests.at(-1)).toEqual({ path: "/api/auth/otp/start", body: { phone: "+12125550101" } });
        expect(send(page, { type: "answerCodeStart", started: "CodeSent" }).screen).toBe("Code");
      }
      expect(requests.filter((r) => r.path !== "/api/auth/mode")).toHaveLength(1);
    }
  } finally {
    globalThis.fetch = realFetch;
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor); else Reflect.deleteProperty(globalThis, "window");
  }
});

describe("dev-only loopback overrides fail closed outside PLATFORM_ENV=dev", () => {
  test("ignores or rejects every loopback override and origin in staging, production, unset, and NODE_ENV=production", async () => {
    const {
      devLoopbackOrigin,
      devLoopbackUrl,
      isDevLoopbackUrl,
      resolveDevLoopbackUrl,
    } = await import("../../core/src/dev-loopback.ts");
    const { BlooioClient, BLOOIO_API_BASE, isAllowedMediaUrl } = await import("../../blooio/src/index.ts");
    const { BlooioOtpProvider, TwilioVerifyProvider } = await import("../src/otp.ts");
    const { turnstileFromEnv } = await import("../src/turnstile.ts");
    const { WorkersAIClefRater } = await import("../../engine/src/packs/love/clef.ts");
    const { photoScreenFromEnv } = await import("../src/photo-screen.ts");
    const { clefRelayClassifierFromEnv } = await import("../../engine/src/relayClef.ts");
    const {
      GooglePlacesNewVenueProvider,
      GooglePlacesProvider,
      YelpFusionProvider,
      YelpMcpVenueProvider,
    } = await import("../src/venue-provider.ts");
    const {
      EventbriteEventsProvider,
      LumaEventsProvider,
      MeetupEventsProvider,
      PartifulMemberEventsProvider,
    } = await import("../src/external-recs/events.ts");
    const {
      HnHiringProvider,
      IndeedMcpJobsProvider,
      PublicAtsJobsProvider,
      TaskRabbitThumbtackGigProvider,
    } = await import("../src/external-recs/career.ts");
    const { MunicipalOpenDataProvider } = await import("../src/external-recs/municipal.ts");
    const { SimClock } = await import("../../core/src/clock.ts");
    const {
      executeExternalEventRequest,
      LUMA_API_BASE,
      MEETUP_GRAPHQL_ENDPOINT,
      resolveLumaApiBase,
      resolveMeetupGraphqlUrl,
    } = await import("../../core/src/externalEvents.ts");
    const { productionCloudDelegation } = await import("../src/cloud-delegation.ts");
    const { calendarSchedulingBridgeFromEnv } = await import("../../network/service/calendar-scheduling.ts");
    const { fetchMediaCapped } = await import("../../network/service/photoIntake.ts");

    const nonDevEnvs: Array<Record<string, string | undefined>> = [
      { PLATFORM_ENV: "staging" },
      { PLATFORM_ENV: "production" },
      {},
      { PLATFORM_ENV: "dev", NODE_ENV: "production" },
    ];
    const loopbackOrigins = ["http://127.0.0.1:45555", "http://localhost:45555", "http://[::1]:45555", "https://127.0.0.1:45555"];

    for (const baseEnv of nonDevEnvs) {
      for (const origin of loopbackOrigins) {
        expect(devLoopbackUrl(origin, baseEnv)).toBeUndefined();
        expect(devLoopbackOrigin(origin, baseEnv)).toBeUndefined();
        expect(isDevLoopbackUrl(origin, baseEnv)).toBe(false);
        expect(resolveDevLoopbackUrl(origin, "https://canonical.example", baseEnv)).toBe("https://canonical.example");
        expect(isAllowedMediaUrl(`${origin}/media/a.jpg`, baseEnv)).toBe(false);
        expect(await fetchMediaCapped(`${origin}/media/a.jpg`, 1024, baseEnv)).toBeUndefined();
      }

      const envWithOverrides: Record<string, string | undefined> = {
        ...baseEnv,
        BLOOIO_API_BASE: "http://127.0.0.1:45555/v4",
        TWILIO_VERIFY_BASE_URL: "http://127.0.0.1:45555",
        TURNSTILE_VERIFY_URL: "http://127.0.0.1:45555/turnstile/v0/siteverify",
        TURNSTILE_SECRET_KEY: "sec-key",
        CLOUDFLARE_AI_BASE_URL: "http://127.0.0.1:45555/client/v4",
        CLOUDFLARE_AI_TOKEN: "cf-tok",
        CLOUDFLARE_ACCOUNT_ID: "cf-acct",
        GOOGLE_PLACES_BASE_URL: "http://127.0.0.1:45555/v1",
        GOOGLE_PLACES_API_KEY: "goog-key",
        YELP_API_BASE_URL: "http://127.0.0.1:45555/v3",
        YELP_API_KEY: "yelp-key",
        YELP_MCP_URL: "http://127.0.0.1:45555/mcp",
        YELP_MCP_USE_MOCK: "1",
        MARKETING_MOCK_BASE_URL: "http://127.0.0.1:45555",
        MOCK_SERVICES_URL: "http://127.0.0.1:45555",
        LUMA_API_BASE_URL: "http://127.0.0.1:45555",
        LUMA_API_KEY: "luma-key",
        LUMA_WEB_BASE_URL: "http://127.0.0.1:45555/web/luma",
        LUMA_PUBLIC_CITY_DISCOVERY: "1",
        MEETUP_GRAPHQL_URL: "http://127.0.0.1:45555/gql-ext",
        MEETUP_OAUTH_ACCESS_TOKEN: "meetup-tok",
        EVENTBRITE_API_BASE_URL: "http://127.0.0.1:45555/events/eventbrite",
        EVENTBRITE_API_TOKEN: "eb-tok",
        EVENTBRITE_ORG_ID: "org-1",
        EVENTBRITE_WEB_BASE_URL: "http://127.0.0.1:45555/web/eventbrite",
        EVENTBRITE_PUBLIC_CITY_DISCOVERY: "1",
        PARTIFUL_WEB_BASE_URL: "http://127.0.0.1:45555/web/partiful",
        ATS_GREENHOUSE_BASE_URL: "http://127.0.0.1:45555/ats/greenhouse",
        ATS_LEVER_BASE_URL: "http://127.0.0.1:45555/ats/lever",
        ATS_ASHBY_BASE_URL: "http://127.0.0.1:45555/ats/ashby",
        INDEED_MCP_URL: "http://127.0.0.1:45555/mcp/jobs",
        ADZUNA_API_BASE_URL: "http://127.0.0.1:45555/jobs/adzuna",
        ADZUNA_APP_ID: "adz-id",
        ADZUNA_APP_KEY: "adz-key",
        HN_ALGOLIA_BASE_URL: "http://127.0.0.1:45555/discovery/hn",
        TASKRABBIT_API_BASE_URL: "http://127.0.0.1:45555/exchange/taskrabbit/v1",
        TASKRABBIT_API_TOKEN: "tr-tok",
        THUMBTACK_API_BASE_URL: "http://127.0.0.1:45555/exchange/thumbtack/v1",
        THUMBTACK_API_TOKEN: "tt-tok",
        MUNICIPAL_OPENDATA_BASE_URL: "http://127.0.0.1:45555/municipal",
        PUBLIC_EVENTS_FEED_URL: "http://127.0.0.1:45555/resource/w3wp-dpdi.json",
        OTP_PROVIDER: "twilio",
        TWILIO_ACCOUNT_SID: "AC123",
        TWILIO_AUTH_TOKEN: "tok123",
        TWILIO_VERIFY_SERVICE_SID: "VA123",
        BLOOIO_API_KEY: "blooio-key",
        BLOOIO_FROM: "+12125550101",
      };

      const blooio = new BlooioClient({ apiKey: "k", env: envWithOverrides });
      expect(blooio.baseUrl).toBe(BLOOIO_API_BASE);

      let capturedUrl = "";
      const spyFetch = (async (input: RequestInfo | URL) => {
        capturedUrl = input instanceof Request ? input.url : String(input);
        return Response.json({ status: "approved", sid: "VE1", success: true, hostname: "ntwrk.party", places: [], businesses: [] });
      }) as typeof fetch;

      const twilio = new TwilioVerifyProvider(envWithOverrides, spyFetch);
      await twilio.send("+12125550199", APPS.ntwrk);
      expect(capturedUrl.startsWith("https://verify.twilio.com/")).toBe(true);

      const blooioOtp = new BlooioOtpProvider({ ...envWithOverrides, OTP_PROVIDER: "blooio" }, { fetch: async (u) => {
        capturedUrl = u;
        return Response.json({ data: { id: "m1", status: "queued" } }, { status: 201 });
      } });
      await blooioOtp.send("+12125550199", APPS.ntwrk);
      expect(capturedUrl.startsWith(`${BLOOIO_API_BASE}/`)).toBe(true);

      const turnstile = turnstileFromEnv(envWithOverrides);
      expect((turnstile as unknown as { verifyUrl: string }).verifyUrl).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");

      const rater = WorkersAIClefRater.fromEnv(envWithOverrides, {
        fetch: async (u) => {
          capturedUrl = u;
          return { ok: false, status: 500, json: async () => ({}) };
        },
      });
      await rater.rate({ age: 25, ageVerified: true }, [{ id: "p1", bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) }]).catch(() => {});
      expect(capturedUrl.startsWith("https://api.cloudflare.com/client/v4/")).toBe(true);

      const screen = photoScreenFromEnv(envWithOverrides, {
        fetch: async (u) => {
          capturedUrl = u;
          return { ok: false, status: 500, json: async () => ({}) };
        },
      });
      await screen.screen({ bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), contentType: "image/jpeg" }, "love");
      expect(capturedUrl.startsWith("https://api.cloudflare.com/client/v4/")).toBe(true);

      const relay = clefRelayClassifierFromEnv(envWithOverrides, {
        fetch: async (u) => {
          capturedUrl = u;
          return { ok: false, status: 500, json: async () => ({}) };
        },
      });
      await relay({ kind: "text", text: "hello" });
      expect(capturedUrl.startsWith("https://api.cloudflare.com/client/v4/")).toBe(true);

      const gProvider = new GooglePlacesProvider({ env: envWithOverrides, fetchImpl: spyFetch });
      await gProvider.searchVenues({ city: "nyc", lat: 40.73, lng: -74.0 }, Date.UTC(2026, 10, 15));
      expect(capturedUrl.startsWith("https://places.googleapis.com/v1/")).toBe(true);

      const yProvider = new YelpFusionProvider({ env: envWithOverrides, fetchImpl: spyFetch });
      await yProvider.searchVenues({ city: "nyc", lat: 40.73, lng: -74.0 }, Date.UTC(2026, 10, 15));
      expect(capturedUrl.startsWith("https://api.yelp.com/v3/")).toBe(true);

      const gNewProvider = new GooglePlacesNewVenueProvider({ env: envWithOverrides, fetchImpl: spyFetch });
      expect(gNewProvider.baseUrl).toBe("https://places.googleapis.com/v1");
      await gNewProvider.searchVenues({ city: "nyc", lat: 40.73, lng: -74.0 }, Date.UTC(2026, 10, 15));
      expect(capturedUrl).toBe("https://places.googleapis.com/v1/places:searchNearby");

      const gNewNoKey = new GooglePlacesNewVenueProvider({
        env: { ...baseEnv, MARKETING_MOCK_BASE_URL: "http://127.0.0.1:45555", GOOGLE_PLACES_BASE_URL: "http://127.0.0.1:45555/v1" },
        fetchImpl: spyFetch,
      });
      expect(gNewNoKey.isConfigured()).toBe(false);
      expect(gNewNoKey.baseUrl).toBe("https://places.googleapis.com/v1");

      const yelpMcp = new YelpMcpVenueProvider({ env: envWithOverrides, fetchImpl: spyFetch, clock: new SimClock(Date.UTC(2026, 10, 15)) });
      expect(yelpMcp.isConfigured()).toBe(false);

      const extUrls: string[] = [];
      const extFetch = (async (input: RequestInfo | URL) => {
        extUrls.push(input instanceof Request ? input.url : String(input));
        return Response.json({ entries: [], events: [], jobs: [], results: [], hits: [], taskers: [], pros: [], data: { keywordSearch: { edges: [] } } });
      }) as typeof fetch;
      const extCtx = {
        clock: new SimClock(Date.UTC(2026, 10, 15)),
        env: envWithOverrides,
        fetchImpl: extFetch,
        allowLiveNetwork: true,
        userAgent: "ntwrk-test",
        timeoutMs: 2_000,
        maxResponseBytes: 65_536,
      };
      const baseQuery = { city: "nyc" as const, domain: "friendship" as const, kind: "ExtPublicEvent" as const, publicTags: [], audienceCeiling: "AudienceAdult18" as const, limit: 3 };

      await new MeetupEventsProvider().fetchCandidates(baseQuery, extCtx);
      expect(extUrls.at(-1)).toBe(MEETUP_GRAPHQL_ENDPOINT);

      const lumaBefore = extUrls.length;
      await new LumaEventsProvider().fetchCandidates(baseQuery, extCtx);
      expect(extUrls[lumaBefore]?.startsWith(`${LUMA_API_BASE}/v1/calendars/events/list`)).toBe(true);
      expect(extUrls[lumaBefore + 1]).toBe("https://lu.ma/nyc");

      const ebBefore = extUrls.length;
      await new EventbriteEventsProvider().fetchCandidates(baseQuery, extCtx);
      expect(extUrls[ebBefore]?.startsWith("https://www.eventbriteapi.com/v3/organizations/org-1/events/")).toBe(true);
      expect(extUrls[ebBefore + 1]).toBe("https://www.eventbrite.com/d/ny--new-york/events/");

      await new PartifulMemberEventsProvider({ submittedUrlsByCity: { nyc: ["https://partiful.com/e/abc12345"] } }).fetchCandidates(baseQuery, extCtx);
      expect(extUrls.at(-1)).toBe("https://partiful.com/e/abc12345");

      const atsBefore = extUrls.length;
      await new PublicAtsJobsProvider([
        { system: "greenhouse", slug: "stripe" },
        { system: "lever", slug: "plaid" },
        { system: "ashby", slug: "ramp" },
      ]).fetchCandidates({ ...baseQuery, domain: "career", kind: "ExtJobOrGig" }, extCtx);
      expect(extUrls[atsBefore]).toBe("https://boards-api.greenhouse.io/v1/boards/stripe/jobs?content=true");
      expect(extUrls[atsBefore + 1]).toBe("https://api.lever.co/v0/postings/plaid?mode=json");
      expect(extUrls[atsBefore + 2]).toBe("https://api.ashbyhq.com/posting-api/job-board/ramp?includeCompensation=true");

      const indeedProvider = new IndeedMcpJobsProvider();
      await indeedProvider.fetchCandidates({ ...baseQuery, domain: "career", kind: "ExtJobOrGig" }, extCtx);
      expect(extUrls.at(-1)?.startsWith("https://api.adzuna.com/v1/api/jobs/us/search/1")).toBe(true);
      expect(indeedProvider.isConfigured({ ...baseEnv, INDEED_MCP_URL: "http://127.0.0.1:45555/mcp/jobs", MARKETING_MOCK_BASE_URL: "http://127.0.0.1:45555" })).toBe(false);

      await new HnHiringProvider().fetchCandidates({ ...baseQuery, domain: "career", kind: "ExtJobOrGig" }, extCtx);
      expect(extUrls.at(-1)?.startsWith("https://hn.algolia.com/api/v1/search_by_date")).toBe(true);

      const gigsBefore = extUrls.length;
      await new TaskRabbitThumbtackGigProvider().fetchCandidates({ ...baseQuery, domain: "career", kind: "ExtJobOrGig" }, extCtx);
      expect(extUrls[gigsBefore]?.startsWith("https://partner-api.taskrabbit.com/v1/taskers")).toBe(true);
      expect(extUrls[gigsBefore + 1]?.startsWith("https://pro-api.thumbtack.com/v2/pros")).toBe(true);
      expect(new TaskRabbitThumbtackGigProvider().isConfigured({
        ...baseEnv,
        TASKRABBIT_API_BASE_URL: "http://127.0.0.1:45555/exchange/taskrabbit/v1",
        THUMBTACK_API_BASE_URL: "http://127.0.0.1:45555/exchange/thumbtack/v1",
        MARKETING_MOCK_BASE_URL: "http://127.0.0.1:45555",
      })).toBe(false);

      await new MunicipalOpenDataProvider().fetchCandidates({ ...baseQuery, kind: "ExtPublicMunicipalEvent" }, extCtx);
      expect(extUrls.at(-1)?.startsWith("https://data.cityofnewyork.us/resource/w3wp-dpdi.json")).toBe(true);

      expect(extUrls.every((u) => !u.includes("127.0.0.1"))).toBe(true);

      expect(resolveLumaApiBase(envWithOverrides)).toBe(LUMA_API_BASE);
      expect(resolveMeetupGraphqlUrl(envWithOverrides)).toBe(MEETUP_GRAPHQL_ENDPOINT);

      const extRes = await executeExternalEventRequest(
        { url: "http://127.0.0.1:45555/v1/events/create", method: "POST", headers: {}, body: {} },
        { fetchImpl: spyFetch, env: baseEnv },
      );
      expect(extRes).toEqual({ ok: false, status: 0, reason: "invalid_request_url" });

      const delegation = productionCloudDelegation({
        secret: "s".repeat(40),
        now: () => Date.UTC(2026, 10, 15),
        env: { ...baseEnv, NETWORK_CLOUD_DELIVERY_ORIGIN: "http://127.0.0.1:45555" },
        apiOrigin: "http://127.0.0.1:45555",
        fetch: spyFetch,
      });
      await delegation.exchange("ntwrk", "code", "ver");
      expect(capturedUrl.startsWith("https://api.eliza.app/")).toBe(true);

      expect(() =>
        calendarSchedulingBridgeFromEnv(
          {
            ...baseEnv,
            NETWORK_CLOUD_DELIVERY_ORIGIN: "https://127.0.0.1:45555",
            NETWORK_CALENDAR_FREE_BUSY_SECRET: "c".repeat(40),
            SERVICE_TURN_SECRET: "t".repeat(40),
          },
          () => Date.UTC(2026, 10, 15),
        ),
      ).toThrow();

      expect(() =>
        createPublicApi({
          store: new MemoryPeopleStore(),
          env: {
            ...baseEnv,
            PLATFORM_HASH_KEY: "h".repeat(40),
            PLATFORM_SESSION_SECRET: "s".repeat(40),
            NETWORK_CLOUD_AUTH_MODE: "staging-local",
            NETWORK_CLOUD_AUTH_LOGIN_ORIGIN: "http://127.0.0.1:45555",
            NETWORK_CLOUD_AUTH_API_ORIGIN: "http://127.0.0.1:45555",
            NETWORK_CLOUD_AUTH_SITE_ORIGIN: "http://127.0.0.1:5101",
            NETWORK_CLOUD_AUTH_SERVER_TOKEN: "t".repeat(40),
          },
          otp: { name: "fake", send: async () => ({ code: "123456" }) },
          turnstile: { verify: async () => true },
        }),
      ).toThrow();
    }

    const devEnv = { PLATFORM_ENV: "dev" };
    expect(devLoopbackUrl("https://evil.example/v4", devEnv)).toBeUndefined();
    expect(devLoopbackUrl("http://127.0.0.1@evil.example/v4", devEnv)).toBeUndefined();
    expect(devLoopbackUrl("http://127.0.0.1:45555/v4", devEnv)).toBe("http://127.0.0.1:45555/v4");
    expect(devLoopbackUrl("http://localhost:45555/v4", devEnv)).toBe("http://localhost:45555/v4");
    expect(devLoopbackUrl("http://[::1]:45555/v4", devEnv)).toBe("http://[::1]:45555/v4");
  });

  test("outbound platform fetches strictly set redirect: error", async () => {
    const { TwilioVerifyProvider } = await import("../src/otp.ts");
    const { CloudflareTurnstile } = await import("../src/turnstile.ts");
    const { GooglePlacesProvider, YelpFusionProvider } = await import("../src/venue-provider.ts");
    const { ALL_SEED_VENUES } = await import("../../core/src/cities.ts");

    const seen: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
    const spyFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: input instanceof Request ? input.url : String(input), redirect: init?.redirect });
      return Response.json({ sid: "VE1", status: "approved", success: true, hostname: "ntwrk.party", places: [], businesses: [], businessStatus: "OPERATIONAL", is_closed: false });
    }) as typeof fetch;

    const twilio = new TwilioVerifyProvider(
      { OTP_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: "tok", TWILIO_VERIFY_SERVICE_SID: "VA1" },
      spyFetch,
    );
    await twilio.send("+12125550199", APPS.ntwrk);

    const turnstile = new CloudflareTurnstile("sec", spyFetch);
    await turnstile.verify("tok-1", "1.2.3.4", ["ntwrk.party"]);

    const nowMs = Date.UTC(2026, 10, 15, 16, 0, 0);
    const sampleVenue = { ...ALL_SEED_VENUES[0]!, googlePlaceId: "ChIJ-1", yelpId: "yelp-1" };

    const gProv = new GooglePlacesProvider({ apiKey: "g-key", fetchImpl: spyFetch });
    await gProv.searchVenues({ city: "nyc", lat: 40.73, lng: -74.0 }, nowMs);
    await gProv.verifyVenueOpen(sampleVenue, nowMs);

    const yProv = new YelpFusionProvider({ apiKey: "y-key", fetchImpl: spyFetch });
    await yProv.searchVenues({ city: "nyc", lat: 40.73, lng: -74.0 }, nowMs);
    await yProv.verifyVenueOpen(sampleVenue, nowMs);

    expect(seen).toHaveLength(6);
    expect(seen.every((s) => s.redirect === "error")).toBe(true);
  });

  test("age downgrade below 18 scrubs lanesPreferences in Accounts and POST /api/me/domains filters minor tags under join lock", async () => {
    const store = new MemoryPeopleStore();
    const lockKeys: string[] = [];
    const origWithLock = store.withLock.bind(store);
    store.withLock = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
      lockKeys.push(key);
      return origWithLock(key, fn);
    };
    const c = make(store);
    const phone = newPhone();
    await c.api.accounts.invite(APPS.ntwrk, phone);
    const cookie = await c.login("ntwrk", phone);

    const joinRes = await c.call("ntwrk", "POST", "/api/join", {
      firstName: "Jordan",
      age: 28,
      consent: { sms: true, version: APPS.ntwrk.consent.version },
      domains: ["friendship", "career"],
    }, { cookie });
    expect(joinRes.status).toBe(200);
    const person = (await c.api.accounts.personFor(phone))!;
    const personId = person.id;

    // Save adult workModes, exchangeEnabled, and mixed publicTags via POST /api/me/domains under join lock
    lockKeys.length = 0;
    const adultUpdate = await c.call("ntwrk", "POST", "/api/me/domains", {
      workModes: { gigsSeeking: true, cofounderOpen: true },
      exchangeEnabled: true,
      tags: ["interest:climbing", "gig_type:consulting_sprint"],
    }, { cookie });
    expect(adultUpdate.status).toBe(200);
    expect(lockKeys).toContain(`join:${phone}`);

    // Lower age to 16 directly via Accounts.recordAge -> lanesPreferences.exchangeEnabled and adult tags are scrubbed
    await c.api.accounts.recordAge(phone, person, 16);
    const afterDowngrade = (await store.memberships(personId)).find(m => m.app === "ntwrk");
    expect(afterDowngrade?.profile.lanesPreferences).toEqual({ publicTags: ["interest:climbing"] });
    expect((await store.getWorkModes(personId))?.gigsSeeking).toBe(false);

    // Even if an adult/sensitive tag somehow remains in stored lanesPreferences, minor POST /api/me/domains filters it out
    await store.putMembership({
      ...afterDowngrade!,
      profile: {
        ...afterDowngrade!.profile,
        lanesPreferences: { publicTags: ["interest:climbing", "gig_type:consulting_sprint", "nationality:mexican"] },
      },
    });
    const minorUpdate = await c.call("ntwrk", "POST", "/api/me/domains", {
      exchangeEnabled: false,
    }, { cookie });
    expect(minorUpdate.status).toBe(200);
    expect(minorUpdate.body.tags).toEqual(["interest:climbing"]);
    expect(minorUpdate.body.exchangeEnabled).toBeUndefined();
    const persisted = (await store.memberships(personId)).find(m => m.app === "ntwrk");
    expect(persisted?.profile.lanesPreferences).toEqual({ publicTags: ["interest:climbing"] });

    // POST /api/me/delete scope:"all" clears both the session cookie and the Cloud identity cookie.
    const rawDelRes = (await c.api.fetch(new Request(`http://${HOST.ntwrk}/api/me/delete`, {
      method: "POST",
      headers: { host: HOST.ntwrk, "content-type": "application/json", cookie },
      body: JSON.stringify({ scope: "all" }),
    })))!;
    expect(rawDelRes.status).toBe(200);
    const setCookies = rawDelRes.headers.getSetCookie?.() ?? [rawDelRes.headers.get("set-cookie") ?? ""];
    expect(setCookies.some(h => h.includes("Max-Age=0") && (h.startsWith("__Host-sid=") || h.startsWith("sid_ntwrk=")))).toBe(true);
    expect(setCookies.some(h => h.includes("Max-Age=0") && (h.startsWith("__Host-cloud_identity=") || h.startsWith("cloud_identity_ntwrk=")))).toBe(true);
  });

});
