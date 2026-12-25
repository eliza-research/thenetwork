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

  test("owner flipping between the route check and stop is refused, new owner untouched", async () => {
    const store = new MemoryPeopleStore();
    const now = Date.UTC(2026, 9, 8, 15);
    const stopped: unknown[] = [];
    const api = createPublicApi({
      store, otp: { name: "fake", async send() { return { code: "123456" }; } },
      now: () => now, env: { PLATFORM_ENV: "dev" }, log: () => {}, minStartMs: 0, minVerifyMs: 0,
      onStop: ctx => { stopped.push(ctx); },
    });
    const phone = "+12125550102";
    const ownerA = await api.accounts.createPerson(phone, "otp_sms", 30);
    const ownerB = await api.accounts.createPerson("+12125550103", "otp_sms", 30);
    await store.putMembership({ app: "love", personId: ownerB.id, memberId: "love_B", state: "active", review: null, firstName: "Bee", profile: {}, joinedAt: now, leftAt: null });
    await store.addConsent({ e164: phone, app: "love", state: "opted_in", source: "web_form", at: now });
    const { token } = await api.sessions.create("love", phone, ownerA.id);
    // Number change commits mid-request: route check still sees A, stop's own read sees B.
    const findPhone = store.findPhone.bind(store);
    let reads = 0;
    store.findPhone = async e164 => {
      if (++reads === 2) store.phones.set(phone, { ...store.phones.get(phone)!, personId: ownerB.id });
      return findPhone(e164);
    };
    const res = await api.fetch(new Request("http://localhost:5102/api/me/stop", {
      method: "POST", headers: { host: "localhost:5102", "content-type": "application/json", cookie: `sid_love=${token}` }, body: "{}",
    }));
    expect(res!.status).toBe(401);
    expect(stopped).toEqual([]);
    expect((await store.lastConsent(phone, "love")).global).toBeUndefined();
  });

  test("owner flipping inside stop, after its person read, writes no consent for the new owner", async () => {
    const store = new MemoryPeopleStore();
    const now = Date.UTC(2026, 9, 8, 15);
    const stopped: unknown[] = [];
    const api = createPublicApi({
      store, otp: { name: "fake", async send() { return { code: "123456" }; } },
      now: () => now, env: { PLATFORM_ENV: "dev" }, log: () => {}, minStartMs: 0, minVerifyMs: 0,
      onStop: ctx => { stopped.push(ctx); },
    });
    const phone = "+12125550104";
    const ownerA = await api.accounts.createPerson(phone, "otp_sms", 30);
    const ownerB = await api.accounts.createPerson("+12125550105", "otp_sms", 30);
    await store.putMembership({ app: "love", personId: ownerA.id, memberId: "love_A", state: "active", review: null, firstName: "Ay", profile: {}, joinedAt: now, leftAt: null });
    await store.putMembership({ app: "love", personId: ownerB.id, memberId: "love_B", state: "active", review: null, firstName: "Bee", profile: {}, joinedAt: now, leftAt: null });
    await store.addConsent({ e164: phone, app: "love", state: "opted_in", source: "web_form", at: now });
    const { token } = await api.sessions.create("love", phone, ownerA.id);
    // The route and stop reads both see A; the number changes to B only when consent would be written.
    const addGlobalStopIfOwner = store.addGlobalStopIfOwner.bind(store);
    store.addGlobalStopIfOwner = async (e, expectedOwnerId) => {
      store.phones.set(phone, { ...store.phones.get(phone)!, personId: ownerB.id });
      return addGlobalStopIfOwner(e, expectedOwnerId);
    };
    const res = await api.fetch(new Request("http://localhost:5102/api/me/stop", {
      method: "POST", headers: { host: "localhost:5102", "content-type": "application/json", cookie: `sid_love=${token}` }, body: "{}",
    }));
    expect(res!.status).toBe(401);
    expect(stopped).toEqual([]);
    expect((await store.lastConsent(phone, "love")).global).toBeUndefined();
  });

  test("matched binding still resumes and stops the owner", async () => {
    const store = new MemoryPeopleStore();
    const now = Date.UTC(2026, 9, 8, 15);
    const resumed: unknown[] = [], stopped: unknown[] = [];
    const api = createPublicApi({
      store, otp: { name: "fake", async send() { return { code: "123456" }; } },
      now: () => now, env: { PLATFORM_ENV: "dev" }, log: () => {}, minStartMs: 0, minVerifyMs: 0,
      onResume: ctx => { resumed.push(ctx); }, onStop: ctx => { stopped.push(ctx); },
    });
    const phone = "+12125550106";
    const owner = await api.accounts.createPerson(phone, "otp_sms", 30);
    await store.putMembership({ app: "love", personId: owner.id, memberId: "love_owner", state: "active", review: null, firstName: "Owner", profile: {}, joinedAt: now, leftAt: null });
    await store.addConsent({ e164: phone, app: "love", state: "opted_in", source: "web_form", at: now });
    const { token } = await api.sessions.create("love", phone, owner.id);
    const call = async (path: string) => (await api.fetch(new Request(`http://localhost:5102${path}`, {
      method: "POST", headers: { host: "localhost:5102", "content-type": "application/json", cookie: `sid_love=${token}` }, body: "{}",
    })))!.status;
    expect(await call("/api/me/resume")).toBe(200);
    expect(await call("/api/me/stop")).toBe(200);
    expect(resumed).toEqual([{ app: expect.objectContaining({ id: "love" }), personId: owner.id, memberId: "love_owner", e164: phone }]);
    expect(stopped).toEqual([{ app: expect.objectContaining({ id: "love" }), personId: owner.id, memberId: "love_owner", e164: phone }]);
    expect((await store.lastConsent(phone, "love")).global?.state).toBe("opted_out");
  });

  test("null personId legacy session is grandfathered as phone-scoped for resume and stop", async () => {
    const store = new MemoryPeopleStore();
    const now = Date.UTC(2026, 9, 8, 15);
    const resumed: unknown[] = [], stopped: unknown[] = [];
    const api = createPublicApi({
      store, otp: { name: "fake", async send() { return { code: "123456" }; } },
      now: () => now, env: { PLATFORM_ENV: "dev" }, log: () => {}, minStartMs: 0, minVerifyMs: 0,
      onResume: ctx => { resumed.push(ctx); }, onStop: ctx => { stopped.push(ctx); },
    });
    const phone = "+12125550107";
    const owner = await api.accounts.createPerson(phone, "otp_sms", 30);
    await store.putMembership({ app: "love", personId: owner.id, memberId: "love_owner", state: "active", review: null, firstName: "Owner", profile: {}, joinedAt: now, leftAt: null });
    await store.addConsent({ e164: phone, app: "love", state: "opted_in", source: "web_form", at: now });
    const { token } = await api.sessions.create("love", phone, null);
    const call = async (path: string) => (await api.fetch(new Request(`http://localhost:5102${path}`, {
      method: "POST", headers: { host: "localhost:5102", "content-type": "application/json", cookie: `sid_love=${token}` }, body: "{}",
    })))!.status;
    expect(await call("/api/me/resume")).toBe(200);
    expect(await call("/api/me/stop")).toBe(200);
    expect(resumed).toHaveLength(1);
    expect(stopped).toHaveLength(1);
    expect((await store.lastConsent(phone, "love")).global?.state).toBe("opted_out");
  });

  test("mismatched binding is refused before membership state, even with no live membership", async () => {
    const store = new MemoryPeopleStore();
    const now = Date.UTC(2026, 9, 8, 15);
    const resumed: unknown[] = [];
    const api = createPublicApi({
      store, otp: { name: "fake", async send() { return { code: "123456" }; } },
      now: () => now, env: { PLATFORM_ENV: "dev" }, log: () => {}, minStartMs: 0, minVerifyMs: 0,
      onResume: ctx => { resumed.push(ctx); },
    });
    const phone = "+12125550108";
    await api.accounts.createPerson(phone, "otp_sms", 30);
    const { token } = await api.sessions.create("love", phone, "00000000-0000-4000-8000-000000000999");
    const res = await api.fetch(new Request("http://localhost:5102/api/me/resume", {
      method: "POST", headers: { host: "localhost:5102", "content-type": "application/json", cookie: `sid_love=${token}` }, body: "{}",
    }));
    expect(res!.status).toBe(401);
    expect(resumed).toEqual([]);
  });

  test("person record missing for the phone refuses a bound session on resume and stop", async () => {
    const store = new MemoryPeopleStore();
    const now = Date.UTC(2026, 9, 8, 15);
    const resumed: unknown[] = [], stopped: unknown[] = [];
    const api = createPublicApi({
      store, otp: { name: "fake", async send() { return { code: "123456" }; } },
      now: () => now, env: { PLATFORM_ENV: "dev" }, log: () => {}, minStartMs: 0, minVerifyMs: 0,
      onResume: ctx => { resumed.push(ctx); }, onStop: ctx => { stopped.push(ctx); },
    });
    const phone = "+12125550109";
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
