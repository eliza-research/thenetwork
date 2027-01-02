import { describe, expect, test } from "vitest";
import { Accounts, APPS, type AppInfo, MemoryPeopleStore, OtpService, SessionService } from "@thenetwork/platform";
import type { McpAppId } from "../src/apps.ts";
import { platformHooks } from "../src/hooks.ts";
import { FakeOtp, HASH_KEY, PHONE_A } from "./harness.ts";

describe("platformHooks mutation and photo safety guards", () => {
  test("blocks submitProfile, setAvailability, setRedLines, photoHoldings, and photoRequest when held, safety-held, under review, memberHeld, banned, opted-out, or minor-signaled", async () => {
    const clock = { t: Date.UTC(2026, 10, 16, 12, 0, 0) };
    const now = () => clock.t;
    const store = new MemoryPeopleStore();
    const otp = new OtpService(store, new FakeOtp(), { hashKey: HASH_KEY, now });
    let safetyHeld = false;
    let memberHeld = false;
    const accounts = new Accounts(store, {
      hashKey: HASH_KEY,
      now,
      apps: id => (APPS as Record<string, AppInfo>)[id]!,
      hooks: {
        hasActiveSafetyHold: async () => safetyHeld,
      },
    });
    const sessions = new SessionService(store, { secret: "sec", phoneHash: e164 => accounts.phoneHash(e164), now });
    const appOf = (id: McpAppId) => (APPS as Record<string, AppInfo | undefined>)[id];

    const calls: string[] = [];
    const hooks = platformHooks({
      store,
      otp,
      accounts,
      sessions,
      app: appOf,
      memberHeld: async () => memberHeld,
      submitProfile: async () => { calls.push("submitProfile"); return "accepted"; },
      setAvailability: async () => { calls.push("setAvailability"); return { ok: true, summary: "weekends" }; },
      setRedLines: async () => { calls.push("setRedLines"); return { ok: true, redLines: ["vegan"] }; },
      photoHoldings: async () => { calls.push("photoHoldings"); return { text: "1 photo", photos: [] }; },
      photoRequest: async () => { calls.push("photoRequest"); return { status: "done", text: "ok" }; },
    });

    const personId = "person-safety-hook-1";
    const key = accounts.phoneHash(PHONE_A);
    await store.createPerson({ id: personId, e164: PHONE_A, method: "otp_sms", at: clock.t, lowestAge: 28, phoneHash: key });
    const baseMembership = {
      app: "love" as const,
      personId,
      memberId: "love_m1",
      state: "active" as const,
      review: null as "recycled_number" | null,
      firstName: "Rae",
      profile: {},
      joinedAt: clock.t,
      leftAt: null,
    };
    await store.putMembership(baseMembership);

    const expectAllBlocked = async () => {
      calls.length = 0;
      expect(await hooks.submitProfile!(personId, "love", key, "hello")).toBe("not_member");
      expect((await hooks.setAvailability!(personId, "love", key, { days: ["friday"] })).ok).toBe(false);
      expect((await hooks.setRedLines!(personId, "love", key, { redLines: ["vegan"] })).ok).toBe(false);
      expect(await hooks.photoHoldings!(personId, "love", key)).toBeUndefined();
      expect((await hooks.photoRequest!(personId, "love", key, "add")).status).toBe("unavailable");
      expect(calls).toEqual([]);
    };

    // 1. Active safety hold blocks all mutation and photo hooks.
    safetyHeld = true;
    await expectAllBlocked();
    safetyHeld = false;

    // 2. Engine memberHeld blocks all mutation and photo hooks.
    memberHeld = true;
    await expectAllBlocked();
    memberHeld = false;

    // 3. Membership under review blocks all mutation and photo hooks.
    await store.putMembership({ ...baseMembership, review: "recycled_number" });
    await expectAllBlocked();
    await store.putMembership(baseMembership);

    // 4. Phone hold blocks all mutation and photo hooks.
    await store.setPhoneHold(PHONE_A, "recycled_number", clock.t);
    await expectAllBlocked();
    await store.setPhoneHold(PHONE_A, null, clock.t);

    // 5. Open minor signal blocks photoHoldings and photoRequest.
    store.minorSignals.add(personId);
    calls.length = 0;
    expect(await hooks.photoHoldings!(personId, "love", key)).toBeUndefined();
    expect((await hooks.photoRequest!(personId, "love", key, "add")).status).toBe("unavailable");
    expect(calls).toEqual([]);
    store.minorSignals.delete(personId);

    // 6. Opt-out blocks photoHoldings and photoRequest as well.
    await store.addConsent({
      e164: PHONE_A,
      app: "love",
      line: "+12125550100",
      state: "opted_out",
      source: "keyword:stop",
      wording: "STOP",
      ref: "stop-1",
      at: clock.t + 1,
    });
    calls.length = 0;
    expect(await hooks.photoHoldings!(personId, "love", key)).toBeUndefined();
    expect((await hooks.photoRequest!(personId, "love", key, "add")).status).toBe("unavailable");
    expect(calls).toEqual([]);

    // 7. Ban blocks all mutation and photo hooks even if opted back in.
    await store.addConsent({
      e164: PHONE_A,
      app: "love",
      line: "+12125550100",
      state: "opted_in",
      source: "keyword:start",
      wording: "START",
      ref: "start-1",
      at: clock.t + 2,
    });
    await store.ban({ id: "ban-hook-1", scope: "person", personId, phoneHash: null, reportId: null, reason: "test", bannedBy: "staff", at: clock.t + 2 });
    await expectAllBlocked();
  });
});
