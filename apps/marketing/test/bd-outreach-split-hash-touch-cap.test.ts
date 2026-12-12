// spec/marketingPolicy.md, "Cross-surface contact safety and cooldowns block minors, opt-outs, bans, quiet hours, and spam streaks"
import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import {
  maxOpTouchesPerDay,
  maxUnansweredCold,
} from "../../../packages/core/src/generated/marketingPolicy.ts";
import { gateBdOutreach } from "../src/bd-engine.ts";
import { keyedContactHash } from "../src/policy.ts";
import { MemoryMarketingStore } from "../src/store.ts";

const env = { PLATFORM_HASH_KEY: "test-platform-hash-key-32bytes-min" };
const DAY_MS = 86_400_000;

describe('spec/marketingPolicy.md, "Cross-surface contact safety and cooldowns ... spam streaks" for BD outreach', () => {
  test("operational touches recorded under the email hash and the phone hash add up against the daily cap", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 12, 15, 0, 0));
    const store = new MemoryMarketingStore({ clock });
    const deal = {
      id: "bd_split_hash",
      campaignId: "camp_bd",
      contactEmail: "owner@venue.example",
      businessPhone: "+14155550123",
    };
    const emailHash = keyedContactHash("email", deal.contactEmail, env)!;
    const phoneHash = keyedContactHash("phone", deal.businessPhone, env)!;
    expect(emailHash).not.toBe(phoneHash);

    const viaEmail = Math.ceil(maxOpTouchesPerDay / 2);
    const viaPhone = maxOpTouchesPerDay - viaEmail;
    expect(viaEmail).toBeLessThan(maxOpTouchesPerDay);
    expect(viaPhone).toBeLessThan(maxOpTouchesPerDay);
    for (let i = 0; i < viaEmail; i += 1) {
      await store.recordContactTouchpoint({ contactHash: emailHash, surface: "bd", isCold: false });
    }
    for (let i = 0; i < viaPhone; i += 1) {
      await store.recordContactTouchpoint({ contactHash: phoneHash, surface: "bd", isCold: false });
    }

    const gate = await gateBdOutreach({ deal, store, clock, env, isCold: false, isQuietHours: false });
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toBe("operational_daily_touch_cap_reached");
  });

  test("unanswered cold touches older than 30d split across email and phone hashes combine against maxUnansweredCold", async () => {
    const startMs = Date.UTC(2026, 9, 1, 15, 0, 0);
    const clock = new SimClock(startMs);
    const store = new MemoryMarketingStore({ clock });
    const deal = {
      id: "bd_split_streak",
      campaignId: "camp_bd",
      contactEmail: "owner@venue.example",
      businessPhone: "+14155550123",
    };
    const emailHash = keyedContactHash("email", deal.contactEmail, env)!;
    const phoneHash = keyedContactHash("phone", deal.businessPhone, env)!;

    expect(maxUnansweredCold).toBe(2);
    // 40d before evaluation: 1 unanswered cold touch on email.
    await store.recordContactTouchpoint({ contactHash: emailHash, surface: "bd", isCold: true });
    // 35d before evaluation: 1 unanswered cold touch on phone.
    clock.advance(5 * DAY_MS);
    await store.recordContactTouchpoint({ contactHash: phoneHash, surface: "bd", isCold: true });
    // Advance 35d so both touches are >30d old (cooldown and 30d cap pass; only streak cap applies).
    clock.advance(35 * DAY_MS);

    const gate = await gateBdOutreach({ deal, store, clock, env, isCold: true, isQuietHours: false });
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toBe("cold_unanswered_streak_cap");
  });

  test("an answered touch on one hash resets an earlier cold streak on the other hash", async () => {
    const startMs = Date.UTC(2026, 9, 1, 15, 0, 0);
    const clock = new SimClock(startMs);
    const store = new MemoryMarketingStore({ clock });
    const deal = {
      id: "bd_split_streak_reset",
      campaignId: "camp_bd",
      contactEmail: "owner@venue.example",
      businessPhone: "+14155550123",
    };
    const emailHash = keyedContactHash("email", deal.contactEmail, env)!;
    const phoneHash = keyedContactHash("phone", deal.businessPhone, env)!;

    // 45d ago: cold touch on email.
    await store.recordContactTouchpoint({ contactHash: emailHash, surface: "bd", isCold: true });
    // 40d ago: answered touch on phone breaks the cross-channel streak.
    clock.advance(5 * DAY_MS);
    await store.recordContactTouchpoint({
      contactHash: phoneHash,
      surface: "bd",
      isCold: false,
      answered: true,
    });
    // 35d ago: one unanswered cold touch on phone after the reply (streak = 1 < maxUnansweredCold).
    clock.advance(5 * DAY_MS);
    await store.recordContactTouchpoint({ contactHash: phoneHash, surface: "bd", isCold: true });
    clock.advance(35 * DAY_MS);

    const gate = await gateBdOutreach({ deal, store, clock, env, isCold: true, isQuietHours: false });
    expect(gate.allowed).toBe(true);
  });
});
