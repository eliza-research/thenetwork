import { describe, expect, test } from "vitest";
import { APPS, type AppId } from "../src/apps.ts";
import { createPublicApi } from "../src/api.ts";
import { MemoryPeopleStore } from "../src/store.ts";

const HOST: Record<AppId, string> = {
  ntwrk: "localhost:5101",
  love: "localhost:5102",
  career: "localhost:5103",
  friendship: "localhost:5104",
};

function makeHarness(store: MemoryPeopleStore) {
  const clock = { t: Date.UTC(2026, 9, 9, 15) };
  const codes = new Map<string, string>();
  let sends = 0;
  const forwarded: Array<{ appId: AppId; personId: string; memberId?: string; body: Record<string, unknown> }> = [];
  const api = createPublicApi({
    store,
    env: { PLATFORM_ENV: "dev" },
    now: () => clock.t,
    minStartMs: 0,
    minVerifyMs: 0,
    log: () => {},
    ipOf: () => "198.51.100.42",
    otp: {
      name: "fake",
      send: async e164 => {
        sends += 1;
        const code = String(100000 + ((sends * 7919) % 900000));
        codes.set(e164, code);
        return { code };
      },
    },
    onStartIdentityVerification: async (req, ctx) => {
      const body = (await req.json()) as Record<string, unknown>;
      forwarded.push({ ...ctx, body });
      return new Response(JSON.stringify({ ok: true, sessionId: "vs_test", returnUrl: body.returnUrl ?? null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const call = async (app: AppId, method: string, path: string, body?: unknown, cookie?: string) => {
    const res = (await api.fetch(new Request(`http://${HOST[app]}${path}`, {
      method,
      headers: {
        host: HOST[app],
        origin: `http://${HOST[app]}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(cookie ? { cookie } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })))!;
    const text = await res.text();
    return {
      status: res.status,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
      cookie: res.headers.get("set-cookie")?.split(";")[0],
    };
  };

  const login = async (app: AppId, phone: string) => {
    expect((await call(app, "POST", "/api/auth/otp/start", { phone })).status).toBe(200);
    const verify = await call(app, "POST", "/api/auth/otp/verify", { phone, code: codes.get(phone) });
    expect(verify.status).toBe(200);
    clock.t += 31_000;
    return verify.cookie!;
  };

  const joinAdult = async (app: AppId, phone: string) => {
    const cookie = await login(app, phone);
    const res = await call(app, "POST", "/api/join", {
      firstName: "Avery",
      age: 29,
      consent: { sms: true, wording: APPS[app].consent.text },
    }, cookie);
    expect(res.status).toBe(200);
    return cookie;
  };

  return { api, clock, call, login, joinAdult, forwarded };
}

describe("POST /api/verify/identity/start membership, consent, and returnUrl guards", () => {
  test("rejects off-origin, cross-brand, protocol-relative, credentialed, and non-string returnUrl values", async () => {
    const store = new MemoryPeopleStore();
    const h = makeHarness(store);
    const cookie = await h.joinAdult("ntwrk", "+12125550101");

    const badUrls: unknown[] = [
      "https://evil.example/phish",
      "https://slop.date/done",
      "//evil.example/phish",
      "/\\evil.example/phish",
      "https://user:pass@ntwrk.party/connect",
      "javascript:alert(1)",
      "   ",
      12345,
      "https://ntwrk.party/connect\nX-Injected: 1",
    ];
    for (const returnUrl of badUrls) {
      const res = await h.call("ntwrk", "POST", "/api/verify/identity/start", { returnUrl }, cookie);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ ok: false, error: "invalid_return_url" });
    }
    expect(h.forwarded).toHaveLength(0);

    // Same-brand canonical HTTPS domain and relative same-origin path succeed.
    const okCanonical = await h.call(
      "ntwrk",
      "POST",
      "/api/verify/identity/start",
      { returnUrl: "https://ntwrk.party/connect?verified=1" },
      cookie,
    );
    expect(okCanonical.status).toBe(200);
    expect(okCanonical.body?.returnUrl).toBe("https://ntwrk.party/connect?verified=1");

    const okRelative = await h.call(
      "ntwrk",
      "POST",
      "/api/verify/identity/start",
      { returnUrl: "/connect?done=1" },
      cookie,
    );
    expect(okRelative.status).toBe(200);
    expect(okRelative.body?.returnUrl).toBe("http://localhost:5101/connect?done=1");
    expect(h.forwarded).toHaveLength(2);
  });

  test("blocks non-members, removed/invited memberships, review-held memberships, and STOP opt-outs", async () => {
    const store = new MemoryPeopleStore();
    const h = makeHarness(store);

    // Person joined friendship only, tries to start Stripe Identity on ntwrk without a ntwrk membership.
    const phone1 = "+12125550102";
    await h.joinAdult("friendship", phone1);
    const ntwrkCookie1 = await h.login("ntwrk", phone1);
    const crossApp = await h.call("ntwrk", "POST", "/api/verify/identity/start", {}, ntwrkCookie1);
    expect(crossApp.status).toBe(403);
    expect(crossApp.body).toEqual({ ok: false, error: "not_member" });

    // Invited (not yet joined) membership on ntwrk is blocked.
    await h.api.accounts.invite(APPS.ntwrk, phone1);
    const invitedRes = await h.call("ntwrk", "POST", "/api/verify/identity/start", {}, ntwrkCookie1);
    expect(invitedRes.status).toBe(403);
    expect(invitedRes.body).toEqual({ ok: false, error: "not_member" });

    // Removed membership (after leaving) is blocked.
    const phone2 = "+12125550103";
    const cookie2 = await h.joinAdult("ntwrk", phone2);
    const person2 = (await h.api.accounts.personFor(phone2))!;
    await h.api.accounts.leave(APPS.ntwrk, { e164: phone2, personId: person2.id });
    const removedRes = await h.call("ntwrk", "POST", "/api/verify/identity/start", {}, cookie2);
    expect(removedRes.status).toBe(403);
    expect(removedRes.body).toEqual({ ok: false, error: "not_member" });

    // Membership under staff review is blocked with 403 review.
    const phone3 = "+12125550104";
    const cookie3 = await h.joinAdult("ntwrk", phone3);
    const person3 = (await h.api.accounts.personFor(phone3))!;
    const m3 = (await store.getMembership(person3.id, "ntwrk"))!;
    await store.putMembership({ ...m3, review: "recycled_number" });
    const reviewRes = await h.call("ntwrk", "POST", "/api/verify/identity/start", {}, cookie3);
    expect(reviewRes.status).toBe(403);
    expect(reviewRes.body?.error).toBe("review");

    // Opted-out (STOP) member is blocked with 403 stopped.
    const phone4 = "+12125550105";
    const cookie4 = await h.joinAdult("ntwrk", phone4);
    await store.addConsent({
      app: "ntwrk",
      e164: phone4,
      at: h.clock.t + 1000,
      line: "sms",
      ref: "stop-1",
      state: "opted_out",
      source: "sms",
    });
    const stoppedRes = await h.call("ntwrk", "POST", "/api/verify/identity/start", {}, cookie4);
    expect(stoppedRes.status).toBe(403);
    expect(stoppedRes.body).toEqual({ ok: false, error: "stopped" });

    expect(h.forwarded).toHaveLength(0);
  });
});
