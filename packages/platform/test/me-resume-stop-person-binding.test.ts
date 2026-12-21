import { describe, expect, test } from "vitest";
import { createPublicApi } from "../src/api.ts";
import { MemoryPeopleStore } from "../src/store.ts";

describe("person-bound session cannot resume or stop another person", () => {
  test("mismatched binding is refused and neither hook fires", async () => {
    const store = new MemoryPeopleStore();
    const now = Date.UTC(2026, 9, 8, 15);
    const resumed: unknown[] = [], stopped: unknown[] = [];
    const api = createPublicApi({
      store, otp: { name: "fake", async send() { return { code: "123456" }; } },
      now: () => now, env: { PLATFORM_ENV: "dev" }, log: () => {}, minStartMs: 0, minVerifyMs: 0,
      onResume: ctx => { resumed.push(ctx); }, onStop: ctx => { stopped.push(ctx); },
    });
    const phone = "+12125550101";
    const owner = await api.accounts.createPerson(phone, "otp_sms", 30);
    await store.putMembership({ app: "love", personId: owner.id, memberId: "love_owner", state: "active", review: null, firstName: "Owner", profile: {}, joinedAt: now, leftAt: null });
    await store.addConsent({ e164: phone, app: "love", state: "opted_in", source: "web_form", at: now });
    const { token } = await api.sessions.create("love", phone, "00000000-0000-4000-8000-000000000999");
    const call = async (path: string) => (await api.fetch(new Request(`http://localhost:5102${path}`, {
      method: "POST", headers: { host: "localhost:5102", "content-type": "application/json", cookie: `sid_love=${token}` }, body: "{}",
    })))!.status;
    expect(await call("/api/me/resume")).toBe(401);
    expect(await call("/api/me/stop")).toBe(401);
    expect(resumed).toEqual([]);
    expect(stopped).toEqual([]);
    expect((await store.lastConsent(phone, "love")).global).toBeUndefined();
  });
});
