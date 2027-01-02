// The public API end to end through createPublicApi().fetch, with a fake OTP provider (nothing is
// sent) and a test clock. Every case runs on the memory store and on Postgres (PgPeopleStore).
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { APPS, type AppId, type AppInfo } from "../src/apps.ts";
import { createPublicApi, type PublicApi, type PublicApiOptions } from "../src/api.ts";
import { detectKeyword, keywordEvent, lastEvents, resolveConsent } from "../src/consent.ts";
import { InvitationUnavailable } from "../src/invite-links.ts";
import type { OtpProvider } from "../src/otp.ts";
import { PgPeopleStore } from "../src/pg-store.ts";
import { MemoryPeopleStore, type PeopleStore } from "../src/store.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";

const HOSTS: Record<AppId, string> = { ntwrk: "localhost:5101", love: "localhost:5102", career: "localhost:5103", friendship: "localhost:5104" };
/** Invite-only ntwrk fixture for tests covering invite_only / referral invariants (default APPS.ntwrk is open signup). */
const INVITE_ONLY_NTWRK: Record<AppId, AppInfo> = { ...APPS, ntwrk: { ...APPS.ntwrk, joinMode: "invite" } };
/** What a site sends next to the ticked box: the app's own opt-in text (GET /api/app returns it). */
const consentOf = (app: AppId) => ({ sms: true, wording: APPS[app].consent.text });

/** Records each code it "sends". Nothing leaves the process. */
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

interface Ctx { ip: string; api: PublicApi; store: PeopleStore; otp: FakeOtp; clock: { t: number }; forgotten: string[]; joined: string[]; ages: number[] }

let phoneSeq = 0, ipSeq = 0;
/** A fresh fictional number per call (555-01xx is reserved for fiction). */
const newPhone = () => { phoneSeq++; return `+1${String(212 + Math.floor(phoneSeq / 100))}55501${String(phoneSeq % 100).padStart(2, "0")}`; };

function make(store: PeopleStore, extra: Partial<PublicApiOptions> = {}): Ctx {
  const clock = { t: Date.UTC(2026, 9, 8, 15) };
  const otp = new FakeOtp();
  const forgotten: string[] = [], joined: string[] = [], ages: number[] = [];
  const api = createPublicApi({
    // x-real-ip stands for the client IP a signed site router passes (proxy.ts); the proxy tests check the real rule.
    store, otp, now: () => clock.t, env: { PLATFORM_ENV: "dev" }, ipOf: req => req.headers.get("x-real-ip") ?? "unknown", minStartMs: 40, minVerifyMs: 0, log: () => {},
    onJoin: ({ membership, age }) => { joined.push(membership.memberId); ages.push(age); },
    onForget: ({ memberId }) => { forgotten.push(memberId); },
    onExport: ({ memberId }) => ({ memberId, facets: [] }),
    ...extra,
  });
  return { ip: `198.51.100.${++ipSeq}`, api, store, otp, clock, forgotten, joined, ages };
}

async function call(c: Ctx, app: AppId, method: string, path: string, body?: unknown, cookie?: string, headers: Record<string, string> = {}) {
  const res = (await c.api.fetch(new Request(`http://${HOSTS[app]}${path}`, {
    method, headers: { host: HOSTS[app], "x-real-ip": c.ip, ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })))!;
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text, setCookie: res.headers.get("set-cookie") ?? "" };
}

/** OTP login on one app's site. Returns the cookie header to send back. */
async function login(c: Ctx, app: AppId, phone: string): Promise<string> {
  expect((await call(c, app, "POST", "/api/auth/otp/start", { phone })).status).toBe(200);
  const v = await call(c, app, "POST", "/api/auth/otp/verify", { phone, code: c.otp.codes.get(phone) });
  expect(v.status).toBe(200);
  c.clock.t += 31_000; // past the 30 s gap between sends to a number
  return v.setCookie.split(";")[0]!;
}

const join = (c: Ctx, app: AppId, cookie: string, age: number, firstName = "Ana") =>
  call(c, app, "POST", "/api/join", { firstName, age, neighborhood: "Astoria", interests: ["climbing"], consent: consentOf(app) }, cookie);

const stores: { name: string; make: () => Promise<PeopleStore>; skip: boolean }[] = [
  { name: "memory", make: async () => new MemoryPeopleStore(), skip: false },
  { name: "postgres", make: async () => { const url = await migratedDb("api"); pgUrls.push(url); return new PgPeopleStore(url); }, skip: !pgAvailable },
];
const pgUrls: string[] = [];
afterAll(async () => { for (const u of pgUrls) await dropDb(u); });

for (const s of stores) describe.skipIf(s.skip)(`public API (${s.name} store)`, () => {
  let store: PeopleStore;
  beforeAll(async () => { store = await s.make(); }, 120_000);
  afterAll(async () => { await (store as PgPeopleStore).close?.(); });

  test("OTP login, /api/me, join, logout; the session belongs to one app", async () => {
    const c = make(store), phone = newPhone();
    expect((await call(c, "love", "GET", "/api/me")).status).toBe(401);
    const cookie = await login(c, "love", phone);
    expect(cookie).toMatch(/^sid_love=/);
    const me = await call(c, "love", "GET", "/api/me", undefined, cookie);
    expect(me.body).toEqual({ app: "love", phoneMasked: `+1 •••-•••-${phone.slice(-4)}`, membership: null, smsOptedIn: false,
      canJoin: true, signupView: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const j = await join(c, "love", cookie, 29);
    expect(j.status).toBe(200);
    expect(j.body.membership).toMatchObject({ state: "active", firstName: "Ana" });
    expect(c.joined.length).toBe(1);
    expect((await call(c, "love", "GET", "/api/me", undefined, cookie)).body).toMatchObject({ membership: { state: "active" }, smsOptedIn: true, canJoin: false });
    // The dev ports share cookies: a love session is not a career session.
    expect((await call(c, "career", "GET", "/api/me", undefined, cookie.replace("sid_love", "sid_career"))).status).toBe(401);
    expect((await call(c, "love", "POST", "/api/auth/logout", {}, cookie)).status).toBe(200);
    expect((await call(c, "love", "GET", "/api/me", undefined, cookie)).status).toBe(401);
  });

  test("a member invitation reaches only an approved new join on its verified app", async () => {
    const token = "R".repeat(42) + "Q";
    const referral = { tokenHash: "test-hash", inviterMemberId: "ntwrk_inviter" };
    const checked: AppId[] = [];
    const attributed: unknown[] = [];
    let invitationLost = true;
    const c = make(store, {
      apps: INVITE_ONLY_NTWRK,
      findInvitation: async (app, value) => {
        checked.push(app);
        return app === "ntwrk" && value === token ? referral : undefined;
      },
      commitReferredJoin: async ({ app, person, membership, e164, referral, session }) => {
        expect(await store.getMembership(person.id, app.id)).toBeUndefined();
        expect(await store.lastConsent(e164, app.id)).toEqual({});
        if (invitationLost) throw new InvitationUnavailable();
        await store.putMembership(membership);
        await store.addConsent({ e164, app: app.id, state: "opted_in", source: "web_form", at: membership.joinedAt! });
        await store.attachPerson(e164, person.id, session ?? null, membership.joinedAt!);
        attributed.push(referral);
      },
      onJoin: () => { throw new Error("Referred signup uses only its commit hook"); },
    });
    const body = { firstName: "Sam", age: 29, consent: consentOf("ntwrk"), inviteToken: token };
    expect((await call(c, "ntwrk", "POST", "/api/join", body)).status).toBe(401);
    const phone = newPhone();
    const cookie = await login(c, "ntwrk", phone);
    expect((await call(c, "ntwrk", "GET", "/api/me", undefined, cookie)).body).toMatchObject({ reason: "invite_only", canJoin: false });
    expect((await call(c, "ntwrk", "POST", "/api/join", { ...body, consent: consentOf("love") }, cookie)).body.error).toBe("consent_wording");
    expect(checked).toEqual([]);

    const love = await login(c, "love", phone);
    expect((await call(c, "love", "POST", "/api/join", { ...body, consent: consentOf("love") }, love)).body).toEqual({ ok: false, error: "invalid_invitation" });
    expect(await c.api.accounts.personFor(phone)).toBeUndefined();
    expect(await c.api.accounts.optedIn("love", phone)).toBe(false);

    expect((await call(c, "ntwrk", "POST", "/api/join", body, cookie)).body).toEqual({ ok: false, error: "invalid_invitation" });
    expect((await call(c, "ntwrk", "GET", "/api/me", undefined, cookie)).body).toMatchObject({ canJoin: false, membership: null, smsOptedIn: false });
    invitationLost = false;
    const result = await call(c, "ntwrk", "POST", "/api/join", body, cookie);
    expect(result.status).toBe(200);
    expect(result.body.membership).toMatchObject({ state: "active", firstName: "Sam" });
    expect(result.text).not.toContain(token);
    expect(result.text).not.toContain(referral.inviterMemberId);
    expect(attributed).toEqual([referral]);
    expect((await call(c, "ntwrk", "POST", "/api/join", { ...body, inviteToken: "unavailable", firstName: "Changed" }, cookie)).body).toEqual(result.body);
    expect(checked).toEqual(["love", "ntwrk", "ntwrk"]);
    expect(attributed).toEqual([referral]);

    const underage = newPhone();
    const minor = await login(c, "love", underage);
    expect((await call(c, "love", "POST", "/api/join", { ...body, age: 12, consent: consentOf("love") }, minor)).body.error).toBe("under_age");
    const minorRetry = await join(c, "love", minor, 29);
    expect(minorRetry.status).toBe(401);
    expect(minorRetry.body.error).toBe("unauthorized");
    expect((await join(c, "love", await login(c, "love", underage), 29)).body.error).toBe("under_age");
    expect(await c.api.accounts.personFor(underage)).toBeUndefined();
    expect(attributed).toEqual([referral]);
  });

  test("POST /api/join takes a birthdate in place of an age: a date that is not real is invalid_birthdate, both fields are invalid", async () => {
    const c = make(store), phone = newPhone();
    const cookie = await login(c, "friendship", phone);
    const send = (fields: Record<string, unknown>) => call(c, "friendship", "POST", "/api/join", { firstName: "Ana", consent: consentOf("friendship"), ...fields }, cookie);
    expect(await send({ birthdate: "2010-02-30" })).toMatchObject({ status: 400, body: { ok: false, error: "invalid_birthdate", message: "Enter your birth date as year, month and day." } });
    expect(await send({ birthdate: "2010-03-15", age: 16 })).toMatchObject({ status: 400, body: { ok: false, error: "invalid" } });
    expect(await c.api.accounts.personFor(phone)).toBeUndefined();
    expect(await send({ birthdate: "2010-03-15" })).toMatchObject({ status: 200, body: { ok: true } });
    expect(c.ages).toEqual([16]);
  });

  test("POST /api/join keeps a dated campaign as attribution and refuses a phone number in it", async () => {
    const attributions: unknown[] = [];
    const c = make(store, { onJoin: ({ input }) => { attributions.push(input.attribution); } }), phone = newPhone();
    const cookie = await login(c, "friendship", phone);
    const send = (attribution: Record<string, string>) =>
      call(c, "friendship", "POST", "/api/join", { firstName: "Ana", age: 29, consent: consentOf("friendship"), attribution }, cookie);
    expect(await send({ utmCampaign: "launch 212 555 0101" })).toMatchObject({ status: 400, body: { ok: false, error: "invalid" } });
    expect(await send({ utmCampaign: "launch+12125550101" })).toMatchObject({ status: 400, body: { ok: false, error: "invalid" } });
    expect(await c.api.accounts.personFor(phone)).toBeUndefined();
    const dated = { utmSource: "ig", utmCampaign: "nyc-launch-2026-12-05", qrBatch: "2026.12.05" };
    expect(await send(dated)).toMatchObject({ status: 200, body: { ok: true } });
    expect(attributions).toEqual([{ ...dated, qrCode: "2026.12.05" }]);
  });

  test("otp/start: the same status and body for a known and an unknown phone, and at least the minimum time", async () => {
    const c = make(store), known = newPhone(), unknown = newPhone();
    await join(c, "friendship", await login(c, "friendship", known), 30);
    const time = async (phone: string) => { const t0 = performance.now(); const r = await call(c, "friendship", "POST", "/api/auth/otp/start", { phone }); return { r, ms: performance.now() - t0 }; };
    const a = await time(known), b = await time(unknown);
    expect([a.r.status, a.r.text]).toEqual([b.r.status, b.r.text]);
    expect(a.r.body).toEqual({ ok: true });
    expect(Math.min(a.ms, b.ms)).toBeGreaterThanOrEqual(38);
    // A non-+1 number is refused as input, the same for everyone.
    expect((await call(c, "friendship", "POST", "/api/auth/otp/start", { phone: "+44 20 7946 0958" })).body).toEqual({ ok: false, error: "invalid_phone" });
  });

  test("rate limits: 3 sends per number per hour, 30 s between sends, 10 per IP per hour", async () => {
    const c = make(store), phone = newPhone();
    const start = (p: string, ip = "203.0.113.9") => call(c, "career", "POST", "/api/auth/otp/start", { phone: p }, undefined, { "x-real-ip": ip });
    c.clock.t = Date.UTC(2026, 9, 8, 16, 0, 1); // the start of an hour window
    expect((await start(phone)).status).toBe(200);
    const fast = await start(phone);
    expect(fast.status).toBe(429);
    expect(fast.body).toEqual({ ok: false, error: "rate_limited" });
    c.clock.t += 31_000; // the refused try was not counted (platform-12): send 2 of 3
    expect((await start(phone)).status).toBe(200);
    c.clock.t += 31_000;
    expect((await start(phone)).status).toBe(200);
    c.clock.t += 31_000;
    expect((await start(phone)).status).toBe(429); // 4th in the hour
    c.clock.t = Date.UTC(2026, 9, 8, 17, 0, 1);
    expect((await start(phone)).status).toBe(200);
    // Per IP: 10 sends an hour from one address, whatever the numbers.
    const ip = "203.0.113.77";
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) codes.push((await start(newPhone(), ip)).status);
    expect(codes).toEqual([...Array(10).fill(200), 429]);
  });

  test("verify: 5 wrong codes use the challenge up; a code expires after 10 minutes; a code works once", async () => {
    const c = make(store), phone = newPhone();
    await call(c, "friendship", "POST", "/api/auth/otp/start", { phone });
    const right = c.otp.codes.get(phone)!, wrong = right === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) expect((await call(c, "friendship", "POST", "/api/auth/otp/verify", { phone, code: wrong })).body).toEqual({ ok: false, error: "invalid_code" });
    expect((await call(c, "friendship", "POST", "/api/auth/otp/verify", { phone, code: right })).status).toBe(400);

    c.clock.t += 31_000;
    await call(c, "friendship", "POST", "/api/auth/otp/start", { phone });
    c.clock.t += 10 * 60_000 + 1;
    expect((await call(c, "friendship", "POST", "/api/auth/otp/verify", { phone, code: c.otp.codes.get(phone) })).status).toBe(400);

    await call(c, "friendship", "POST", "/api/auth/otp/start", { phone });
    const code = c.otp.codes.get(phone);
    expect((await call(c, "friendship", "POST", "/api/auth/otp/verify", { phone, code })).status).toBe(200);
    expect((await call(c, "friendship", "POST", "/api/auth/otp/verify", { phone, code })).status).toBe(400);
  });

  test("an under-age join stores nothing for that app (a new phone: no person, no phone, no consent)", async () => {
    const c = make(store), phone = newPhone();
    const cookie = await login(c, "love", phone);
    const r = await join(c, "love", cookie, 12);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("under_age");
    expect(await store.findPhone(phone)).toBeUndefined();
    expect(await store.lastConsent(phone, "love")).toEqual({});
    expect(c.joined.length).toBe(0);
  });

  test("age is person-level: 15 on ntwrk (invited), then 25 on love joins as 15 (a minor: never matched)", async () => {
    const c = make(store, { apps: INVITE_ONLY_NTWRK }), phone = newPhone();
    const before = await login(c, "ntwrk", phone);
    expect((await join(c, "ntwrk", before, 15)).body.error).toBe("invite_only");
    const inv = await c.api.accounts.invite(INVITE_ONLY_NTWRK.ntwrk, phone);
    // The invite made the person: a session from before it ends (SD-054), and a new login gets the person.
    expect((await call(c, "ntwrk", "GET", "/api/me", undefined, before)).status).toBe(401);
    const ntwrk = await login(c, "ntwrk", phone);
    expect((await call(c, "ntwrk", "GET", "/api/me", undefined, ntwrk)).body).toMatchObject({ membership: { state: "invited" }, canJoin: true });
    expect((await join(c, "ntwrk", ntwrk, 15)).status).toBe(200);
    // The join keeps the invited member id (an invite may already name it).
    expect(c.joined.at(-1)).toBe(inv!.memberId);
    const love = await login(c, "love", phone);
    // /api/me shows no age from another app (the age is checked at the join only).
    expect((await call(c, "love", "GET", "/api/me", undefined, love)).body).toEqual({ app: "love", phoneMasked: expect.any(String), membership: null,
      smsOptedIn: false, canJoin: true, signupView: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const r = await join(c, "love", love, 25);
    expect(r.status).toBe(200);
    // The network member gets the person's lowest age, not the age typed on this site.
    expect(c.ages.at(-1)).toBe(15);
    const person = await c.api.accounts.personFor(phone);
    expect((await store.memberships(person!.id)).map(m => `${m.app}:${m.state}`).sort()).toEqual(["love:active", "ntwrk:active"]);
    expect(person!.lowestAge).toBe(15);
  });

  test("an invite_only join still records its age statement (spec/siteEnrollment.md)", async () => {
    const c = make(store, { apps: INVITE_ONLY_NTWRK }), phone = newPhone();
    const ntwrk = await login(c, "ntwrk", phone);
    expect((await join(c, "ntwrk", ntwrk, 15)).body.error).toBe("invite_only");
    const love = await login(c, "love", phone);
    expect((await join(c, "love", love, 25)).status).toBe(200);
    expect(c.ages.at(-1)).toBe(15);
    expect((await c.api.accounts.personFor(phone))!.lowestAge).toBe(15);
  });

  test("ntwrk defaults to open adult signup without an invitation", async () => {
    const c = make(store), phone = newPhone();
    const cookie = await login(c, "ntwrk", phone);
    expect((await call(c, "ntwrk", "GET", "/api/app")).body).toMatchObject({ id: "ntwrk", joinMode: "open" });
    expect((await call(c, "ntwrk", "GET", "/api/me", undefined, cookie)).body).toMatchObject({ app: "ntwrk", membership: null, canJoin: true });
    const res = await join(c, "ntwrk", cookie, 29, "Sam");
    expect(res.status).toBe(200);
    expect(res.body.membership).toMatchObject({ state: "active", firstName: "Sam" });
  });

  test.each([
    { inviteToken: undefined, error: "invite_only" },
    { inviteToken: "unavailable", error: "invalid_invitation" },
    { inviteToken: null, error: "invalid_invitation" },
  ])("a browser refusal keeps only the coarse age floor on $error", async ({ inviteToken, error }) => {
    const c = make(store, { apps: INVITE_ONLY_NTWRK }), phone = newPhone();
    const cookie = await login(c, "ntwrk", phone);
    const body = { firstName: "Sam", birthdate: "2011-03-15", consent: consentOf("ntwrk"), inviteToken };
    const stale = await call(c, "ntwrk", "POST", "/api/join", { ...body, signupView: "stale" }, cookie);
    expect(stale.body.error).toBe("account_changed");
    expect(await store.ageFloorRecord(c.api.accounts.phoneHash(phone))).toBeUndefined();
    const denied = await call(c, "ntwrk", "POST", "/api/join", body, cookie);
    expect(denied.body.error).toBe(error);
    expect(await store.findPhone(phone)).toBeUndefined();
    expect(await store.lastConsent(phone, "ntwrk")).toEqual({});
    const floor = await store.ageFloorRecord(c.api.accounts.phoneHash(phone));
    expect(floor).toMatchObject({ age: 15, firstExact: false });
    expect(floor!.readings!.upper - floor!.readings!.lower).toBe(10000);
    expect(c.joined).toEqual([]);
    expect((await join(c, "love", await login(c, "love", phone), 25)).status).toBe(200);
    expect(c.ages).toEqual([15]);
  });

  test.each([
    { inviteToken: undefined, refusal: { error: "invite_only", message: APPS.ntwrk.brand.inviteOnly } },
    { inviteToken: null, refusal: { error: "invalid_invitation" } },
  ])("a refused invite ($inviteToken) ends underage unbound sessions", async ({ inviteToken, refusal }) => {
    const c = make(store, { apps: INVITE_ONLY_NTWRK }), phone = newPhone();
    const cookie = await login(c, "ntwrk", phone);
    const other = await login(c, "love", phone);
    const denied = await call(c, "ntwrk", "POST", "/api/join", { firstName: "Sam", age: 12, consent: consentOf("ntwrk"), inviteToken }, cookie);
    expect(denied.body).toEqual({ ok: false, ...refusal });
    expect(denied.setCookie).toContain("Max-Age=0");
    expect((await call(c, "ntwrk", "GET", "/api/me", undefined, cookie)).status).toBe(401);
    expect((await join(c, "love", other, 25)).status).toBe(401);
    expect((await join(c, "love", await login(c, "love", phone), 25)).body.error).toBe("under_age");
    expect(await store.findPhone(phone)).toBeUndefined();
  });

  test.each([false, true])("an invitation lost at commit keeps a numeric age only for its current owner (held=$0)", async held => {
    const phone = newPhone();
    const c: Ctx = make(store, {
      findInvitation: async () => ({ tokenHash: "test-hash", inviterMemberId: "ntwrk_inviter" }),
      commitReferredJoin: async () => {
        if (held) await store.setPhoneHold(phone, "recycled_number", c.clock.t);
        throw new InvitationUnavailable();
      },
    });
    const body = { firstName: "Sam", birthdate: "2011-03-15", consent: consentOf("ntwrk"), inviteToken: "unavailable-at-commit" };
    const denied = await call(c, "ntwrk", "POST", "/api/join", body, await login(c, "ntwrk", phone));
    expect(denied.body).toEqual({ ok: false, error: "invalid_invitation" });
    expect(await store.lastConsent(phone, "ntwrk")).toEqual({});
    const owner = (await store.findPhone(phone))!;
    expect(await store.getMembership(owner.personId, "ntwrk")).toBeUndefined();
    const age = await store.ageStanding(owner.personId, c.api.accounts.phoneHash(phone));
    expect(age.signup).toBeUndefined();
    expect(age.person?.birth?.birthDate ?? null).toBeNull();
    if (held) {
      expect(age.floor).toBeUndefined();
      expect(age.person?.lowestAge).toBeNull();
      return;
    }
    expect(age.floor).toMatchObject({ age: 15, firstExact: false });
    expect(age.person?.lowestAge).toBe(15);
    expect((await join(c, "love", await login(c, "love", phone), 25)).status).toBe(200);
    expect(c.ages).toEqual([15]);
  });

  test("an invitation lookup cannot use a session ended in the meantime to lower a phone's age", async () => {
    const phone = newPhone();
    let cookie: string;
    const c: Ctx = make(store, {
      findInvitation: async () => {
        await call(c, "ntwrk", "POST", "/api/auth/logout", {}, cookie);
        return undefined;
      },
      commitReferredJoin: async () => { throw new InvitationUnavailable(); },
    });
    cookie = await login(c, "ntwrk", phone);
    const body = { firstName: "Sam", age: 12, consent: consentOf("ntwrk"), inviteToken: "unavailable" };
    expect((await call(c, "ntwrk", "POST", "/api/join", body, cookie)).body.error).toBe("account_changed");
    expect(await store.ageFloorRecord(c.api.accounts.phoneHash(phone))).toBeUndefined();
  });

  test("a successful birth date signup advances on the birthday without a refusal floor", async () => {
    const c = make(store), phone = newPhone();
    const body = { firstName: "Sam", birthdate: "2010-10-11", consent: consentOf("love") };
    expect((await call(c, "love", "POST", "/api/join", body, await login(c, "love", phone))).status).toBe(200);
    const person = await c.api.accounts.personFor(phone);
    expect(await store.ageFloorRecord(c.api.accounts.phoneHash(phone))).toBeUndefined();
    expect(await c.api.accounts.lowestAge(phone, person)).toBe(15);
    c.clock.t = Date.UTC(2026, 9, 12, 15);
    expect(await c.api.accounts.lowestAge(phone, person)).toBe(16);
  });

  test("an underage statement at a missing invitation removes an existing membership", async () => {
    const c = make(store, { apps: INVITE_ONLY_NTWRK }), phone = newPhone();
    expect((await join(c, "love", await login(c, "love", phone), 25)).status).toBe(200);
    const person = await c.api.accounts.personFor(phone);
    expect((await join(c, "ntwrk", await login(c, "ntwrk", phone), 12)).body.error).toBe("invite_only");
    expect(c.forgotten).toEqual(c.joined);
    expect((await store.getMembership(person!.id, "love"))?.state).toBe("removed");
    expect(await c.api.accounts.optedIn("love", phone)).toBe(false);
    expect(await store.getMembership(person!.id, "ntwrk")).toBeUndefined();
  });

  test("a second app finds the same person; export holds only that app; leave one app keeps the other", async () => {
    const c = make(store), phone = newPhone();
    await join(c, "friendship", await login(c, "friendship", phone), 31, "Ben");
    const love = await login(c, "love", phone);
    await join(c, "love", love, 31, "Benji");
    const person = await c.api.accounts.personFor(phone);
    const ms = await store.memberships(person!.id);
    expect(ms.map(m => m.app).sort()).toEqual(["friendship", "love"]);
    const friendshipMember = ms.find(m => m.app === "friendship")!.memberId;

    const ex = await call(c, "love", "GET", "/api/me/export", undefined, love);
    expect(ex.status).toBe(200);
    expect(ex.body.app).toBe("love");
    expect(ex.body.membership.firstName).toBe("Benji");
    expect(ex.text).not.toContain("friends.help");
    expect(ex.text).not.toContain("Ben\"");
    expect(ex.text).not.toContain(friendshipMember);
    expect(ex.body.consent.map((e: any) => e.state)).toEqual(["opted_in"]);

    for (const path of ["/api/me/share", "/api/me/share/revoke"]) {
      expect(await call(c, "love", "POST", path, { fromApp: "friendship", fields: ["interests"] }, love)).toMatchObject({ status: 404, body: { error: "not_found" } });
    }
    expect(await store.shareGrants(person!.id)).toEqual([]);
    const who = { e164: phone, personId: person!.id };
    expect(await c.api.accounts.share(APPS.love, who, "friendship", ["orientation"])).toBe(false);
    expect(await c.api.accounts.share(APPS.love, who, "career", ["interests"])).toBe(false);
    expect(await store.shareGrants(person!.id)).toEqual([]);
    expect(await c.api.accounts.share(APPS.love, who, "friendship", ["interests"])).toBe(true);
    expect((await store.shareGrants(person!.id)).map(g => `${g.fromApp}>${g.toApp}:${g.fields.join(",")}`)).toEqual(["friendship>love:interests"]);

    expect((await call(c, "love", "POST", "/api/me/delete", { scope: "app" }, love)).status).toBe(200);
    expect(c.forgotten.length).toBe(1);
    const after = await store.memberships(person!.id);
    expect(after.map(m => `${m.app}:${m.state}`).sort()).toEqual(["friendship:active", "love:removed"]);
    expect(after.find(m => m.app === "love")!.firstName).toBeNull();
    expect((await store.shareGrants(person!.id))[0]!.revokedAt).not.toBeNull();
    expect(await c.api.accounts.optedIn("love", phone)).toBe(false);
    expect(await c.api.accounts.optedIn("friendship", phone)).toBe(true);
  });

  test("delete all: every membership forgotten, phone and sessions gone, a tombstone and the suppression hash stay", async () => {
    const c = make(store), phone = newPhone();
    const cookie = await login(c, "friendship", phone);
    await join(c, "friendship", cookie, 40);
    await join(c, "career", await login(c, "career", phone), 40);
    const person = await c.api.accounts.personFor(phone);
    const r = await call(c, "friendship", "POST", "/api/me/delete", { scope: "all" }, cookie);
    expect(r.status).toBe(200);
    expect(r.setCookie).toContain("Max-Age=0");
    expect(c.forgotten.length).toBe(2);
    expect(await store.findPhone(phone)).toBeUndefined();
    expect(await store.memberships(person!.id)).toEqual([]);
    const tomb = await store.getPerson(person!.id);
    expect(tomb!.deletedAt).not.toBeNull();
    expect(tomb!.lowestAge).toBeNull();
    expect(await store.isSuppressed(c.api.accounts.phoneHash(phone))).toBe(true);
    expect(await store.lastConsent(phone, "friendship")).toEqual({});
    expect((await call(c, "friendship", "GET", "/api/me", undefined, cookie)).status).toBe(401);
    // The suppression hash is read: a staff invite to a number that deleted everything is refused.
    expect(await c.api.accounts.invite(APPS.ntwrk, phone)).toBeUndefined();
    // A fresh join (a new opt-in by the person) lifts it.
    await join(c, "career", await login(c, "career", phone), 40);
    expect(await store.isSuppressed(c.api.accounts.phoneHash(phone))).toBe(false);
  });

  test("PLAT-01 the under-age refusal is sticky: refused at 12, the session ends and a retry at 25 in a new session is refused (web)", async () => {
    // Before the fix an under-age refusal stored nothing, so the same session joined at once by saying 25.
    // An under-13 refusal also ends the session (SD-491), so a retry needs a new login.
    const c = make(store), phone = newPhone();
    const cookie = await login(c, "love", phone);
    expect((await join(c, "love", cookie, 12)).body.error).toBe("under_age");
    const retry = await join(c, "love", cookie, 25);
    expect(retry.status).toBe(401);
    expect(retry.body.error).toBe("unauthorized");
    expect((await join(c, "love", await login(c, "love", phone), 25)).body.error).toBe("under_age");
    expect((await join(c, "career", await login(c, "career", phone), 30)).body.error).toBe("under_age");
    expect(await store.findPhone(phone)).toBeUndefined(); // still nothing stored for the app: only the age floor
    expect((await store.ageFloorRecord(c.api.accounts.phoneHash(phone)))?.age).toBe(12);
  });

  test("PLAT-03 delete everything keeps the age floor and the blocks: 15, deleted, back at 25 is still 15; a block still holds", async () => {
    const c = make(store), phone = newPhone(), other = newPhone();
    await c.api.accounts.invite(APPS.ntwrk, phone);
    const n = await login(c, "ntwrk", phone);
    expect((await join(c, "ntwrk", n, 15)).status).toBe(200);
    await join(c, "friendship", await login(c, "friendship", other), 30, "Bo");
    const me = (await c.api.accounts.personFor(phone))!, bo = (await c.api.accounts.personFor(other))!;
    await store.block(bo.id, me.id, "friendship", c.clock.t);
    const fresh = await login(c, "ntwrk", phone);
    expect((await call(c, "ntwrk", "POST", "/api/me/delete", { scope: "all" }, fresh)).status).toBe(200);
    const s2 = await login(c, "love", phone);
    expect((await join(c, "love", s2, 25)).status).toBe(200);
    expect(c.ages.at(-1)).toBe(15);
    const back = (await c.api.accounts.personFor(phone))!;
    expect(back.id).toBe(me.id); // the same person again, so blocks against them hold
    expect(back.lowestAge).toBe(15);
    expect(await store.isBlocked(bo.id, back.id)).toBe(true);
  });

  test("a recycled number: after 12 months unseen, a login is put on hold and cannot see or change the old owner's account", async () => {
    const c = make(store), phone = newPhone();
    const old = await login(c, "friendship", phone);
    await call(c, "friendship", "POST", "/api/join", { firstName: "Olivia", age: 34, about: "private bio", consent: consentOf("friendship") }, old);
    c.clock.t += 400 * 24 * 3_600_000;
    const cookie = await login(c, "friendship", phone);
    const me = await call(c, "friendship", "GET", "/api/me", undefined, cookie);
    expect(me.body).toEqual({ app: "friendship", phoneMasked: expect.any(String), membership: null, smsOptedIn: false, canJoin: false, reason: "review" });
    expect(me.text).not.toContain("Olivia");
    for (const [m, path, b] of [["GET", "/api/me/export", undefined], ["POST", "/api/me/delete", { scope: "all" }], ["POST", "/api/me/delete", { scope: "app" }]] as const) {
      const r = await call(c, "friendship", m, path, b, cookie);
      expect([path, r.status, r.body.error]).toEqual([path, 403, "review"]);
      expect(r.text).not.toContain("private bio");
    }
    expect((await join(c, "love", await login(c, "love", phone), 30)).body.error).toBe("review");
    expect((await c.api.accounts.heldPhones()).map(h => h.e164)).toContain(phone);
    // Staff decide: a new owner. The old account is forgotten and the number starts clean.
    const oldId = (await store.findPhone(phone))!.personId;
    expect(await c.api.accounts.clearHold(phone, "new_owner")).toBe(true);
    expect(c.forgotten.length).toBe(1);
    const fresh = await login(c, "friendship", phone);
    expect((await call(c, "friendship", "GET", "/api/me", undefined, fresh)).body).toMatchObject({ membership: null, canJoin: true });
    expect((await join(c, "friendship", fresh, 30, "Nia")).status).toBe(200);
    // The new owner is a new person: the old owner's tombstone (and its blocks) is never revived for them.
    expect((await c.api.accounts.personFor(phone))!.id).not.toBe(oldId);
  });

  test("an active member's login moves last-seen on, so a later join is not held", async () => {
    const c = make(store), phone = newPhone();
    await join(c, "friendship", await login(c, "friendship", phone), 30);
    for (let i = 0; i < 3; i++) { c.clock.t += 200 * 24 * 3_600_000; await login(c, "friendship", phone); }
    const r = await join(c, "career", await login(c, "career", phone), 30);
    expect([r.status, r.body.membership?.state]).toEqual([200, "active"]);
  });

  test("a global web STOP from an app the person has no membership on still pauses their other apps", async () => {
    const stopped: string[] = [];
    const c = make(store, { env: { PLATFORM_ENV: "dev" }, onStop: ({ personId, memberId }) => { stopped.push(`${personId}:${memberId ?? "-"}`); } });
    const phone = newPhone();
    await join(c, "career", await login(c, "career", phone), 30);
    const person = await c.api.accounts.personFor(phone);
    expect((await call(c, "love", "POST", "/api/me/stop", {}, await login(c, "love", phone))).status).toBe(200);
    expect(stopped).toEqual([`${person!.id}:-`]);
    expect(await c.api.accounts.optedIn("career", phone)).toBe(false);
  });

  test("OTP: one number gets 3 codes an hour across every app; a spoofed IP header picks no bucket without a trusted proxy", async () => {
    const c = make(store), phone = newPhone();
    c.clock.t = Date.UTC(2026, 9, 9, 10, 0, 1);
    const codes: number[] = [];
    for (const app of ["love", "career", "friendship", "ntwrk"] as AppId[]) { codes.push((await call(c, app, "POST", "/api/auth/otp/start", { phone })).status); c.clock.t += 31_000; }
    expect(codes).toEqual([200, 200, 200, 429]);
    // No trusted header configured: X-Forwarded-For and CF-Connecting-IP are the client's own words.
    const open = make(store, { ipOf: undefined, env: { PLATFORM_ENV: "dev" } });
    open.clock.t = Date.UTC(2026, 9, 9, 12, 0, 1);
    const spoofed: number[] = [];
    for (let i = 0; i < 12; i++) spoofed.push((await open.api.fetch(new Request(`http://${HOSTS.love}/api/auth/otp/start`, {
      method: "POST", headers: { host: HOSTS.love, "content-type": "application/json", "x-forwarded-for": `10.0.0.${i}`, "cf-connecting-ip": `10.1.0.${i}` },
      body: JSON.stringify({ phone: newPhone() }),
    }), { requestIP: () => ({ address: "192.0.2.50" }) }))!.status);
    expect(spoofed).toEqual([...Array(10).fill(200), 429, 429]);
  });

  test("OTP: a global hourly budget, and code checks are limited per number across apps", async () => {
    const logs: string[] = [];
    const c = make(store, { otpLimits: { globalPerHour: 2 }, log: s => logs.push(s) });
    c.clock.t = Date.UTC(2026, 9, 10, 9, 0, 1);
    const st = async () => (await call(c, "love", "POST", "/api/auth/otp/start", { phone: newPhone() }, undefined, { "x-real-ip": `198.18.0.${++ipSeq % 250}` })).status;
    expect([await st(), await st(), await st()]).toEqual([200, 200, 429]);
    expect(logs.some(l => l.includes("ALERT"))).toBe(true);
    const d = make(store), phone = newPhone();
    d.clock.t = Date.UTC(2026, 9, 10, 11, 0, 1);
    const results: number[] = [];
    for (const app of ["love", "career", "friendship"] as AppId[]) {
      await call(d, app, "POST", "/api/auth/otp/start", { phone }); d.clock.t += 31_000;
      for (let i = 0; i < 4; i++) results.push((await call(d, app, "POST", "/api/auth/otp/verify", { phone, code: "999999" })).status);
    }
    // 12 wrong tries: the 11th and 12th are refused before any check. Then even the right code is refused this hour.
    expect(results.every(r => r === 400)).toBe(true);
    expect((await call(d, "friendship", "POST", "/api/auth/otp/verify", { phone, code: d.otp.codes.get(phone) })).status).toBe(400);
    d.clock.t += 3_600_000;
    await call(d, "friendship", "POST", "/api/auth/otp/start", { phone });
    expect((await call(d, "friendship", "POST", "/api/auth/otp/verify", { phone, code: d.otp.codes.get(phone) })).status).toBe(200);
  });

  test("OTP: checks refused by the per-number budget do not spend the per-IP check budget", async () => {
    const c = make(store), a = newPhone(), b = newPhone();
    c.clock.t = Date.UTC(2026, 9, 10, 13, 0, 1);
    const ip = { "x-real-ip": "203.0.113.9" };
    const verify = (phone: string, code: string) => call(c, "career", "POST", "/api/auth/otp/verify", { phone, code }, undefined, ip);
    await call(c, "career", "POST", "/api/auth/otp/start", { phone: a }, undefined, ip);
    const wrong = c.otp.codes.get(a) === "000000" ? "111111" : "000000";
    for (let i = 0; i < 30; i++) expect((await verify(a, wrong)).status).toBe(400);
    await call(c, "career", "POST", "/api/auth/otp/start", { phone: b }, undefined, ip);
    expect((await verify(b, c.otp.codes.get(b)!)).status).toBe(200);
  });

  test("a rotated session keeps working for a short grace time (requests in flight are not logged out)", async () => {
    const c = make(store), phone = newPhone();
    const cookie = await login(c, "love", phone);
    c.clock.t += 25 * 3_600_000;
    const a = await call(c, "love", "GET", "/api/me", undefined, cookie);
    expect(a.status).toBe(200);
    expect(a.setCookie).toContain("sid_love=");
    expect((await call(c, "love", "GET", "/api/me", undefined, cookie)).status).toBe(200); // in flight with the old cookie
    c.clock.t += 61_000;
    expect((await call(c, "love", "GET", "/api/me", undefined, cookie)).status).toBe(401);
    expect((await call(c, "love", "GET", "/api/me", undefined, a.setCookie.split(";")[0])).status).toBe(200);
  });

  test("a phone-change slot refusal across midnight reports the slot window's remaining second", async () => {
    const c = make(store), phone = newPhone();
    c.clock.t = Date.UTC(2026, 9, 8, 23, 50);
    const cookie = await login(c, "love", phone);
    await join(c, "love", cookie, 33);
    for (let i = 0; i < 3; i++)
      expect((await call(c, "love", "POST", "/api/me/phone/start", { phone: newPhone() }, cookie)).status).toBe(200);
    c.clock.t = Date.UTC(2026, 9, 8, 23, 59, 59);
    const hit = store.hit.bind(store);
    store.hit = async (...args: Parameters<PeopleStore["hit"]>) => {
      const r = await hit(...args);
      if (args[0].startsWith("phone-change:")) c.clock.t += 2_000;
      return r;
    };
    try {
      const res = (await c.api.fetch(new Request(`http://${HOSTS.love}/api/me/phone/start`, {
        method: "POST", headers: { host: HOSTS.love, "x-real-ip": c.ip, "content-type": "application/json", cookie },
        body: JSON.stringify({ phone: newPhone() }),
      })))!;
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toBe("1");
    } finally { store.hit = hit; }
  });

  test("PLAT-12 STOP on the web stops every app (PRD 40.3); leave is one app", async () => {
    const stopper = make(store, { env: { PLATFORM_ENV: "dev" } }), stopped = newPhone();
    const b = await login(stopper, "friendship", stopped);
    await join(stopper, "friendship", b, 33);
    await join(stopper, "career", await login(stopper, "career", stopped), 33);
    expect((await call(stopper, "friendship", "POST", "/api/me/stop", {}, b)).status).toBe(200);
    expect(await stopper.api.accounts.optedIn("friendship", stopped)).toBe(false);
    expect(await stopper.api.accounts.optedIn("career", stopped)).toBe(false);
    expect((await store.lastConsent(stopped, "love")).global).toMatchObject({ app: null, state: "opted_out" });
    expect((await store.lastConsent(stopped, "friendship")).app).toMatchObject({ app: "friendship", state: "opted_in" });
    // The leave button: that app only.
    const c = make(store), phone = newPhone();
    const f = await login(c, "friendship", phone);
    await join(c, "friendship", f, 33);
    await join(c, "career", await login(c, "career", phone), 33);
    expect((await call(c, "friendship", "POST", "/api/me/delete", { scope: "app" }, f)).status).toBe(200);
    expect([await c.api.accounts.optedIn("friendship", phone), await c.api.accounts.optedIn("career", phone)]).toEqual([false, true]);
  });

  test("the app comes from the Host; a different explicit app, an unknown host and a cross-site Origin are refused", async () => {
    const c = make(store);
    expect((await call(c, "career", "GET", "/api/app")).body).toEqual({
      id: "career", name: "peon", domain: "peon.biz", joinMode: "open", minJoinAge: 13, minMatchAge: 18, keywords: ["peon", "career", "peon.biz", "www.peon.biz"],
      poweredBy: "All of these apps are powered by The Network.", consent: APPS.career.consent,
    });
    expect((await call(c, "career", "GET", "/api/app?app=love")).body).toEqual({ ok: false, error: "app_mismatch" });
    expect((await call(c, "career", "POST", "/api/auth/otp/start", { app: "love", phone: newPhone() })).status).toBe(400);
    const res = await c.api.fetch(new Request("http://evil.example/api/app", { headers: { host: "evil.example" } }));
    expect(res!.status).toBe(404);
    expect((await call(c, "career", "POST", "/api/auth/otp/start", { phone: newPhone() }, undefined, { origin: "http://localhost:5102" })).status).toBe(403);
    expect(await c.api.fetch(new Request("http://localhost:5103/index.html"))).toBeUndefined();
  });
});

describe("consent ledger", () => {
  const app = (id: AppId): AppInfo => APPS[id];
  const ev = (a: AppId | null, state: "opted_in" | "opted_out", at: number) => ({ e164: "+12125550199", app: a, state, source: "t", at });
  test("STOP stops one app; STOP ALL stops every app until START on that app's line", () => {
    const events = [ev("love", "opted_in", 1), ev("career", "opted_in", 2), ev("love", "opted_out", 3)];
    expect(resolveConsent(lastEvents(events, "+12125550199", "love"))).toBe("opted_out");
    expect(resolveConsent(lastEvents(events, "+12125550199", "career"))).toBe("opted_in");
    events.push(ev(null, "opted_out", 4));
    expect(resolveConsent(lastEvents(events, "+12125550199", "career"))).toBe("opted_out");
    expect(resolveConsent(lastEvents(events, "+12125550199", "friendship"))).toBe("opted_out");
    events.push(ev("career", "opted_in", 5));
    expect(resolveConsent(lastEvents(events, "+12125550199", "career"))).toBe("opted_in");
    expect(resolveConsent(lastEvents(events, "+12125550199", "love"))).toBe("opted_out");
    // The STOP reply says every app stopped; no STOP text says another app is "not affected" (PLAT-12).
    for (const a of Object.values(APPS)) { expect(a.brand.stop).toContain("any app on this number"); expect(a.brand.stop + a.brand.help).not.toContain("not affected"); }
    expect(app("love").id).toBe("love");
  });
  test("keywords on any app's line: STOP and STOP ALL are every app with the every-app reply, START is this app", () => {
    const p = "+12125550199";
    for (const app of Object.values(APPS)) {
      for (const word of ["Stop!", "stop", "STOP ALL"]) {
        expect(keywordEvent(detectKeyword(word)!, p, app, 1, { line: "+12125550100" })).toEqual({ event: expect.objectContaining({ app: null, state: "opted_out" }), reply: app.brand.stop });
      }
    }
    expect(keywordEvent(detectKeyword(" start ")!, p, APPS.career, 1).event).toMatchObject({ app: "career", state: "opted_in" });
    expect(keywordEvent("help", p, APPS.friendship, 1).event).toBeUndefined();
    expect(detectKeyword("stop by later")).toBeUndefined();
  });
});
