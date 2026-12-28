import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "@thenetwork/core/runtime/postgres";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { effectiveAgesOf } from "../service/snapshot.ts";
import { signStripeIdentityWebhookPayload } from "../service/stripe-identity.ts";

const T = 180_000;
const T0 = Date.UTC(2026, 9, 12, 16);
const WH = "whsec_repro_0123456789abcdef0123456789";
const ADMIN = "repro-admin-token-0123456789abcdef0123456789";

describe.skipIf(!pgAvailable)("stripe identity verified dob webhook", () => {
  let url: string, sql: SQL, service: NetworkService, clock: SimClock;
  const stripeCalls: string[] = [];
  const truth = new Map<string, { year: number; month: number; day: number }>();
  const failingRetrieves = new Set<string>();
  let n = 0;

  const stripe = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? "GET";
    stripeCalls.push(`${method} ${u.pathname}${u.search}`);
    if (method === "POST") return Response.json({ id: `vs_${++n}`, object: "identity.verification_session", status: "requires_input", url: `https://verify.stripe.com/start/vs_${n}`, livemode: false });
    const id = u.pathname.split("/").pop()!;
    if (failingRetrieves.has(id)) return Response.json({ error: { type: "api_error", code: "api_error" } }, { status: 500 });
    const expand = u.searchParams.getAll("expand[]");
    return Response.json({ id, object: "identity.verification_session", status: "verified",
      ...(expand.includes("verified_outputs.dob") ? { verified_outputs: { dob: truth.get(id) } } : {}) });
  }) as typeof fetch;

  beforeAll(async () => {
    url = await migratedDb("stripe_identity_verified_dob");
    sql = new SQL({ url, max: 4 });
    clock = new SimClock(T0);
    service = new NetworkService({
      url, clock,
      env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: "x".repeat(48), NETWORK_ALLOW_MINORS: "1", STRIPE_SECRET_KEY: "sk_test_x", STRIPE_IDENTITY_WEBHOOK_SECRET: WH },
      stripeIdentityFetch: stripe,
      networks: ["ntwrk:nyc", "friendship:nyc", "love:nyc", "career:nyc"].map(id => ({ id, matchingEnabled: false })) as never,
      tokens: `admin@ntwrk:${ADMIN}`,
      adapter: (_net, rt) => new BlooioAdapter({ app: rt.app.id, city: rt.city, from: "+12125550160", clock, env: {}, log: () => {},
        provider: { kind: "sim", send: async r => ({ providerMessageId: `sim:${r.idempotencyKey}`, status: "sent" }) } }),
      notify: false, log: () => {},
      publicApi: { minStartMs: 0, minVerifyMs: 0, otp: { name: "fake", send: async () => ({ code: "123456" }) } },
    });
    await service.start();
  }, T);
  afterAll(async () => { await service?.close(); await sql?.close(); if (url) await dropDb(url); });

  const api = (path: string, body: unknown, cookie?: string) => service.publicFetch(new Request(`http://localhost:5101${path}`, {
    method: "POST", headers: { host: "localhost:5101", origin: "http://localhost:5101", "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) }));

  async function join(phone: string, firstName: string, birthdate: string) {
    clock.advance(MINUTE);
    await api("/api/auth/otp/start", { phone });
    const v = await api("/api/auth/otp/verify", { phone, code: "123456" });
    const sid = v.headers.getSetCookie()[0]!.split(";")[0]!;
    const j = await api("/api/join", { firstName, birthdate, homeCity: "nyc", consent: { sms: true, wording: APPS.ntwrk.consent.text } }, sid);
    expect(j.status).toBe(200);
    const person = (await service.accounts.personFor(phone))!;
    const m = (await service.people.getMembership(person.id, "ntwrk"))!;
    const s = await (await api("/api/verify/identity/start", { returnUrl: "https://ntwrk.party/connect" }, sid)).json() as { sessionId: string };
    return { person, memberId: m.memberId, sessionId: s.sessionId };
  }

  async function webhook(sessionId: string, personId: string) {
    const payload = JSON.stringify({ id: `evt_${sessionId}`, object: "event", type: "identity.verification_session.verified",
      data: { object: { id: sessionId, object: "identity.verification_session", client_secret: null, created: 1, last_error: null,
        last_verification_report: "vr_1", livemode: false, metadata: { person_id: personId }, options: { document: { require_matching_selfie: true } },
        redaction: null, status: "verified", type: "document", url: null } } });
    const res = await service.fetch(new Request("http://localhost/webhooks/stripe-identity", { method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": signStripeIdentityWebhookPayload(payload, WH, Math.floor(clock.now() / 1000)) }, body: payload }));
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }

  const ageOf = (memberId: string) => sql.begin(async tx => {
    await tx`select set_config('app.app_id', 'ntwrk', true)`;
    return (await effectiveAgesOf(tx, "ntwrk", [memberId], clock.now())).get(memberId);
  });
  const facets = (memberId: string) => sql.begin(async tx => {
    await tx`select set_config('app.app_id', 'ntwrk', true)`;
    return (await tx<{ tags: string[]; value: string }[]>`select tags, value from network.facets where member_id=${memberId} and id like '%:verify:%' order by id`).map(r => `${r.tags[0]} (${r.value})`);
  });

  test("an honest adult passes when the webhook carries no expanded verified_outputs", async () => {
    const a = await join("+12125558101", "Avery", "1994-06-15");
    truth.set(a.sessionId, { year: 1994, month: 6, day: 15 });
    const r = await webhook(a.sessionId, a.person.id);
    expect(r.status).toBe(200);
    expect(r.body.outcome).toBe("verified_adult");
    expect(r.body.ageTag).toBe("verify:age:pass");
    expect(r.body.livenessTag).toBe("verify:liveness:pass");
    expect(stripeCalls.some(c => c.startsWith(`GET /v1/identity/verification_sessions/${a.sessionId}`) && c.includes("verified_outputs.dob"))).toBe(true);
    expect(await facets(a.memberId)).toEqual(expect.arrayContaining([expect.stringContaining("verify:age:pass"), expect.stringContaining("verify:liveness:pass")]));
  }, T);

  test("a failed retrieve returns non-2xx, writes no failure, and a retry then passes", async () => {
    const a = await join("+12125558107", "Robin", "1994-06-15");
    truth.set(a.sessionId, { year: 1994, month: 6, day: 15 });
    failingRetrieves.add(a.sessionId);
    const r1 = await webhook(a.sessionId, a.person.id);
    expect(r1.status).toBeGreaterThanOrEqual(500);
    expect(await facets(a.memberId)).toEqual([]);
    failingRetrieves.delete(a.sessionId);
    const r2 = await webhook(a.sessionId, a.person.id);
    expect(r2.status).toBe(200);
    expect(r2.body.outcome).toBe("verified_adult");
    expect(r2.body.duplicate).toBe(false);
  }, T);

  test("a member who claimed 1994 and whose government ID says 2011 has effective age 15", async () => {
    const b = await join("+12125558102", "Blake", "1994-06-15");
    truth.set(b.sessionId, { year: 2011, month: 3, day: 2 });
    const r = await webhook(b.sessionId, b.person.id);
    expect(r.status).toBe(200);
    expect(r.body.outcome).toBe("age_spoof_minor");
    expect(r.body.verifiedAge).toBe(15);
    expect(await ageOf(b.memberId)).toBe(15);
    const [p] = await sql`select lowest_age, birth_date from platform.people where id=${b.person.id}`;
    expect(p.lowest_age).toBe(15);
    expect(p.birth_date).not.toBe(20110302);
    const rt = (service as any).runtimes.get("ntwrk:nyc");
    await rt.refresh?.();
    expect(await rt.unitOfWork((net: any) => net.adultMember(b.memberId))).toBe(false);
  }, T);

  test("a Stripe age pass clears a carried failure on that app", async () => {
    const d = await join("+12125558105", "Emery", "2010-03-02");
    await sql`insert into platform.age_check_carryovers (person_id, app_id) values (${d.person.id}, 'ntwrk')`;
    const failed = async () => (await sql`select count(*)::int as n from platform.teen_age_failures where member_id=${d.memberId}`)[0]!.n;
    expect(await failed()).toBeGreaterThan(0);
    truth.set(d.sessionId, { year: 2010, month: 3, day: 2 });
    const r = await webhook(d.sessionId, d.person.id);
    expect(r.status).toBe(200);
    expect(r.body.outcome).toBe("verified_minor");
    expect(await failed()).toBe(0);
  }, T);

  test("joined with a birth date at 17, also said 17 in chat, turns 18, verifies honestly", async () => {
    const c = await join("+12125558106", "Finley", "2009-05-20");
    await service.accounts.recordAge("+12125558106", c.person, 17);
    clock.advance(400 * 24 * 60 * MINUTE);
    expect(await ageOf(c.memberId)).toBe(18);
    truth.set(c.sessionId, { year: 2009, month: 5, day: 20 });
    const r = await webhook(c.sessionId, c.person.id);
    expect(r.status).toBe(200);
    expect(r.body.outcome).toBe("verified_adult");
    expect(r.body.ageTag).toBe("verify:age:pass");
  }, T);
});
