import { describe, expect, it } from "vitest";
import { platformHooks, type PlatformParts } from "../src/hooks.ts";

function makeParts(overrides: Partial<PlatformParts> = {}): PlatformParts {
  const e164 = "+14155550101";
  const personId = "person-1";
  const phoneKey = "hash-1";
  return {
    app: (id) => ({ id, name: id, joinMode: "open", consent: { text: "ok", version: "v1" } }) as never,
    otp: { start: async () => ({ ok: true }), verify: async () => true } as never,
    store: {
      lastConsent: async () => ({ app: null, global: null }),
      memberships: async () => [],
      withLock: async (_k: string, fn: () => Promise<unknown>) => fn(),
    } as never,
    accounts: {
      byPhoneHash: async (k: string) => (k === phoneKey ? { e164, person: { id: personId } } : null),
      banned: async () => false,
      held: async () => false,
      personFor: async () => ({ id: personId }),
      phoneHash: () => phoneKey,
      lowestAge: async () => 30,
      getWorkModes: async () => undefined,
      activeMembership: async () => ({
        person: { id: personId },
        membership: { memberId: "m1", state: "active", firstName: "Alex", profile: {} },
      }),
      updateDomains: async () => ({
        blocked: [{ domain: "love", reason: "age" }],
        applied: { enabled: [], disabled: [] },
        enabledDomains: ["friendship"],
        availableDomains: ["friendship"],
        workModes: { hiring: false },
      }),
    } as never,
    sessions: {
      authenticate: async () => ({
        session: { e164, personId, tokenHash: "tok-hash" },
        rotated: false,
        token: "tok-1",
      }),
      create: async () => ({ token: "new-tok" }),
    } as never,
    ...overrides,
  };
}

describe("platformHooks session ban, manageDomains ok, cookie max-age, and profile hardening", () => {
  it("session and createSession fail closed for banned or held accounts", async () => {
    const bannedHooks = platformHooks(makeParts({
      accounts: {
        ...makeParts().accounts,
        banned: async () => true,
      } as never,
    }));
    const req = new Request("https://example.com/", { headers: { cookie: "__Host-sid=tok-1" } });
    expect(await bannedHooks.session!("ntwrk", req)).toBeUndefined();
    expect(await bannedHooks.createSession!("ntwrk", { e164: "+14155550101", personId: "person-1" })).toBeUndefined();

    const heldHooks = platformHooks(makeParts({
      accounts: {
        ...makeParts().accounts,
        held: async () => true,
      } as never,
    }));
    expect(await heldHooks.createSession!("ntwrk", { e164: "+14155550101", personId: "person-1" })).toBeUndefined();
  });

  it("manageDomains returns ok=false when every requested domain is blocked and workModes was not requested", async () => {
    const hooks = platformHooks(makeParts());
    const res = await hooks.manageDomains!("person-1", "ntwrk", "hash-1", { enable: ["love"] });
    expect(res.ok).toBe(false);
    expect(res.blocked).toHaveLength(1);

    const resWithWorkModes = await hooks.manageDomains!("person-1", "ntwrk", "hash-1", {
      enable: ["love"],
      workModes: { hiring: true } as never,
    });
    expect(resWithWorkModes.ok).toBe(true);
  });

  it("createSession sanitizes non-finite or non-positive sessionMaxAge instead of emitting Max-Age=NaN", async () => {
    const hooks = platformHooks(makeParts({ sessionMaxAge: Number.NaN }));
    const cookie = await hooks.createSession!("ntwrk", { e164: "+14155550101", personId: "person-1" });
    expect(cookie).toBeDefined();
    expect(cookie).toContain("Max-Age=2592000");
    expect(cookie).not.toContain("NaN");

    const fractionalHooks = platformHooks(makeParts({ sessionMaxAge: 0.9 }));
    const fractionalCookie = await fractionalHooks.createSession!("ntwrk", { e164: "+14155550101", personId: "person-1" });
    expect(fractionalCookie).toContain("Max-Age=2592000");
    expect(fractionalCookie).not.toContain("Max-Age=0;");
  });

  it("readProfile ignores array lanesPreferences and strips padded/cased agent_private tags", async () => {
    const hooks = platformHooks(makeParts({
      store: {
        ...makeParts().store,
        memberships: async () => [
          { state: "active", profile: { lanesPreferences: [] } },
          { state: "active", profile: { lanesPreferences: { exchangeEnabled: true } } },
        ],
      } as never,
      accounts: {
        ...makeParts().accounts,
        activeMembership: async () => ({
          person: { id: "person-1" },
          membership: {
            memberId: "m1",
            state: "active",
            firstName: "Alex",
            profile: {
              lanesPreferences: [],
              tags: [
                { tagId: "hiking", privacyScope: " AGENT_PRIVATE " },
              ],
            },
          },
        }),
      } as never,
    }));
    const profile = await hooks.readProfile("person-1", "ntwrk", "hash-1");
    expect(profile?.exchangeEnabled).toBe(true);
    expect(profile?.tags).toBeUndefined();
  });
});
