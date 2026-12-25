import { describe, expect, it, vi } from "vitest";
import { APPS, Accounts, MemoryPeopleStore, OtpService, type AppInfo } from "@thenetwork/platform";
import type { McpAppId } from "../src/apps.ts";
import { platformHooks, type PlatformParts } from "../src/hooks.ts";
import { addMember, call, connect, FakeOtp, origin, PHONE_A, setup } from "./harness.ts";

const HASH_KEY = "test-hooks-authority-and-hold-key";
const NOW = Date.UTC(2026, 11, 21, 15, 0, 0);

function makeFixture(opts: {
  cloudAuthorityRequired?: (app: McpAppId) => boolean;
  memberHeld?: (app: AppInfo["id"], memberId: string) => Promise<boolean>;
  customManageDomains?: PlatformParts["manageDomains"];
} = {}) {
  const now = () => NOW;
  const store = new MemoryPeopleStore();
  const provider = new FakeOtp();
  const otp = new OtpService(store, provider, { hashKey: HASH_KEY, now });
  const appOf = (id: McpAppId) => (APPS as Record<string, AppInfo | undefined>)[id];
  const accounts = new Accounts(store, { hashKey: HASH_KEY, now, apps: id => (APPS as Record<string, AppInfo>)[id]! });
  const hooks = platformHooks({
    store,
    otp,
    accounts,
    app: appOf,
    ...(opts.cloudAuthorityRequired ? { cloudAuthorityRequired: opts.cloudAuthorityRequired } : {}),
    ...(opts.memberHeld ? { memberHeld: opts.memberHeld } : {}),
    ...(opts.customManageDomains ? { manageDomains: opts.customManageDomains } : {}),
  });
  return { store, provider, otp, accounts, hooks };
}

describe("platformHooks cloud authority and Network-level memberHeld guards", () => {
  it("verifyOtp fails closed without invoking local OTP verification when cloudAuthorityRequired is true", async () => {
    const { otp, hooks } = makeFixture({ cloudAuthorityRequired: app => app === "ntwrk" });
    const verifySpy = vi.spyOn(otp, "verify");

    const ok = await hooks.verifyOtp("ntwrk", "+12125550101", "123456", "198.51.100.1");

    expect(ok).toBe(false);
    expect(verifySpy).not.toHaveBeenCalled();
  });

  it("verifyOtp still verifies locally when cloudAuthorityRequired is false", async () => {
    const { provider, hooks } = makeFixture({ cloudAuthorityRequired: () => false });
    const started = await hooks.startOtp("ntwrk", "+12125550102", "198.51.100.2");
    expect(started).toEqual({ ok: true });
    const code = provider.sent.at(-1)?.code;
    expect(code).toBeTruthy();

    expect(await hooks.verifyOtp("ntwrk", "+12125550102", code!, "198.51.100.2")).toBe(true);
  });

  it("manageDomains blocks domain and workModes mutations when memberHeld is true", async () => {
    const { store, accounts, hooks } = makeFixture({
      memberHeld: async (_app, memberId) => memberId === "ntwrk_held_1",
    });
    const e164 = "+12125550103";
    const key = accounts.phoneHash(e164);
    await store.createPerson({ id: "person_held_1", e164, method: "otp_sms", at: NOW, lowestAge: 30, phoneHash: key });
    await store.putMembership({
      app: "ntwrk",
      personId: "person_held_1",
      memberId: "ntwrk_held_1",
      state: "active",
      review: null,
      firstName: "Alex",
      profile: {},
      joinedAt: NOW - 10_000,
      leftAt: null,
    });

    const result = await hooks.manageDomains!("person_held_1", "ntwrk", key, {
      enable: ["love", "career"],
      workModes: { jobsSeeking: true },
    });

    expect(result.ok).toBe(false);
    expect(result.availableDomains).toEqual([]);
    expect(result.enabledDomains).toEqual([]);
    expect(result.workModes).toBeUndefined();
    expect(result.blocked).toEqual(
      expect.arrayContaining([
        { domain: "love", reason: "held" },
        { domain: "career", reason: "held" },
      ]),
    );
  });

  it("manageDomains does not invoke custom manageDomains handler when memberHeld is true", async () => {
    const customManageDomains = vi.fn<NonNullable<PlatformParts["manageDomains"]>>();
    const { store, accounts, hooks } = makeFixture({
      memberHeld: async (_app, memberId) => memberId === "ntwrk_held_2",
      customManageDomains,
    });
    const e164 = "+12125550104";
    const key = accounts.phoneHash(e164);
    await store.createPerson({ id: "person_held_2", e164, method: "otp_sms", at: NOW, lowestAge: 30, phoneHash: key });
    await store.putMembership({
      app: "ntwrk",
      personId: "person_held_2",
      memberId: "ntwrk_held_2",
      state: "active",
      review: null,
      firstName: "Sam",
      profile: {},
      joinedAt: NOW - 10_000,
      leftAt: null,
    });

    const result = await hooks.manageDomains!("person_held_2", "ntwrk", key, { enable: ["love"] });

    expect(result.ok).toBe(false);
    expect(result.error).toBe("on_hold");
    expect(result.blocked).toEqual([{ domain: "love", reason: "held" }]);
    expect(customManageDomains).not.toHaveBeenCalled();
  });

  it("MCP manage_domains tool reports refusal when custom manageDomains is blocked by a hold on another app", async () => {
    let held = false;
    const fixture = setup();
    await addMember(fixture, PHONE_A, [{ app: "career", state: "active" }, { app: "love", state: "active" }]);
    await fixture.accounts.recordConsent({
      e164: PHONE_A,
      app: "career",
      state: "opted_in",
      source: "keyword:start",
      at: fixture.clock.t,
    });
    const customManageDomains = vi.fn<NonNullable<PlatformParts["manageDomains"]>>(async (personId, app, e164, input) => {
      const res = await fixture.accounts.updateDomains({ personId, e164, ...input, originBrand: app, source: "mcp", held });
      return { ...res, ok: res.blocked.length === 0 };
    });
    const appHooks = platformHooks({
      store: fixture.people,
      otp: fixture.otp,
      accounts: fixture.accounts,
      sessions: fixture.sessions,
      app: id => (APPS as Record<string, AppInfo | undefined>)[id],
      cookieName: id => `sid_${id}`,
      memberHeld: async app => app === "love" && held,
      manageDomains: customManageDomains,
    });
    const appEnv = { ...setup({ platform: appHooks }), provider: fixture.provider };
    const connection = await connect(appEnv, "peon.biz", PHONE_A, { scope: "membership:read profile:write" });
    held = true;

    const response = await call(appEnv, `${origin("peon.biz")}/mcp`, "manage_domains", {
      work_modes: { jobsSeeking: true },
    }, { token: connection.token.access_token });

    expect(customManageDomains).not.toHaveBeenCalled();
    expect(response.body?.result.structuredContent).toMatchObject({
      updated: false,
      blocked: [{ domain: "career", reason: "held" }],
      next_step: "Requested domain changes were not allowed for this account.",
    });
  });

  it("memberDomains withholds domain availability and workModes when memberHeld is true", async () => {
    const { store, accounts, hooks } = makeFixture({
      memberHeld: async (_app, memberId) => memberId === "ntwrk_held_3",
    });
    const e164 = "+12125550105";
    const key = accounts.phoneHash(e164);
    await store.createPerson({ id: "person_held_3", e164, method: "otp_sms", at: NOW, lowestAge: 30, phoneHash: key });
    await store.putMembership({
      app: "ntwrk",
      personId: "person_held_3",
      memberId: "ntwrk_held_3",
      state: "active",
      review: null,
      firstName: "Jordan",
      profile: { lanesPreferences: { exchangeEnabled: true } },
      joinedAt: NOW - 10_000,
      leftAt: null,
    });

    const domains = await hooks.memberDomains!("person_held_3", "ntwrk", key);

    expect(domains).toBeUndefined();
  });

  it("memberDomains and manageDomains continue to work for unheld members", async () => {
    const { store, accounts, hooks } = makeFixture({
      memberHeld: async () => false,
    });
    const e164 = "+12125550106";
    const key = accounts.phoneHash(e164);
    await store.createPerson({ id: "person_ok_1", e164, method: "otp_sms", at: NOW, lowestAge: 30, phoneHash: key });
    await store.putMembership({
      app: "ntwrk",
      personId: "person_ok_1",
      memberId: "ntwrk_ok_1",
      state: "active",
      review: null,
      firstName: "Taylor",
      profile: {},
      joinedAt: NOW - 10_000,
      leftAt: null,
    });

    const before = await hooks.memberDomains!("person_ok_1", "ntwrk", key);
    expect(before?.availableDomains).toEqual(expect.arrayContaining(["friendship", "career", "love"]));

    const updated = await hooks.manageDomains!("person_ok_1", "ntwrk", key, { enable: ["career"] });
    expect(updated.ok).toBe(true);
    expect(updated.enabledDomains).toContain("career");
  });
});
