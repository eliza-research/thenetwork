import { describe, expect, test } from "vitest";
import { APPS } from "../src/apps.ts";
import { createPublicApi } from "../src/api.ts";
import type { OtpProvider } from "../src/otp.ts";
import { MemoryPeopleStore } from "../src/store.ts";

class FakeOtp implements OtpProvider {
  readonly name = "fake";
  readonly codes = new Map<string, string>();
  async send(e164: string) {
    const code = "123456";
    this.codes.set(e164, code);
    return { code };
  }
}

describe("POST /api/me/domains enable/disable overlap", () => {
  test("a domain in both enable and disable is rejected and changes nothing", async () => {
    const store = new MemoryPeopleStore();
    const otp = new FakeOtp();
    const clock = { t: Date.UTC(2026, 10, 28, 12) };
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
    const call = async (method: string, path: string, body?: unknown, cookie?: string) => {
      const res = (await api.fetch(new Request(`http://localhost:5104${path}`, {
        method,
        headers: {
          host: "localhost:5104",
          "x-real-ip": "198.51.100.9",
          ...(body ? { "content-type": "application/json" } : {}),
          ...(cookie ? { cookie } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })))!;
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null, setCookie: res.headers.get("set-cookie") ?? "" };
    };

    const phone = "+12125550199";
    expect((await call("POST", "/api/auth/otp/start", { phone })).status).toBe(200);
    const verify = await call("POST", "/api/auth/otp/verify", { phone, code: otp.codes.get(phone) });
    expect(verify.status).toBe(200);
    clock.t += 31_000;
    const cookie = verify.setCookie.split(";")[0]!;
    const joined = await call("POST", "/api/join", {
      firstName: "Jordan",
      age: 26,
      consent: { sms: true, wording: APPS.friends.consent.text },
    }, cookie);
    expect(joined.status).toBe(200);
    const person = (await api.accounts.personFor(phone))!;
    expect((await api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["friendship"]);

    const overlap = await call("POST", "/api/me/domains", { enable: ["dating"], disable: ["dating"] }, cookie);
    expect(overlap.status).toBe(400);
    expect(overlap.body).toMatchObject({ ok: false, error: "invalid_domain" });
    // Nothing was provisioned, enabled, paused, or disabled by the contradictory request.
    expect((await api.accounts.memberDomains(person.id, phone)).enabledDomains).toEqual(["friendship"]);
    expect(await store.getMembership(person.id, "slop")).toBeUndefined();
  });
});
