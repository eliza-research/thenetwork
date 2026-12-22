import { describe, expect, test } from "vitest";
import { APPS } from "../src/apps.ts";
import { OtpService } from "../src/otp.ts";
import { MemoryPeopleStore } from "../src/store.ts";

// spec/otpLimits.md: the default code lifetime is ten minutes, and the challenge is
// persisted after the provider accepts the request. Time spent in the rate-limit
// transaction, in the provider send, or in recording the challenge, before the
// record exists, must not shorten it.
describe("OtpService code lifetime", () => {
  test("a slow rate-limit transaction does not shorten the ten minutes after the provider accepts", async () => {
    let t = Date.UTC(2026, 9, 9, 15, 0, 0);
    const store = new MemoryPeopleStore();
    const hitAll = store.hitAll.bind(store);
    let delayed = false;
    store.hitAll = async (...args: Parameters<typeof hitAll>) => {
      const value = await hitAll(...args);
      if (!delayed) { delayed = true; t += 4_000; }
      return value;
    };
    const otp = new OtpService(
      store,
      { name: "fake", send: async () => ({ code: "123456" }) },
      { hashKey: "test-hash-key", now: () => t },
    );
    const phone = "+13125550101";

    expect(await otp.start(APPS.love, phone, "198.51.100.1", false)).toEqual({ ok: true });
    const acceptedAt = t;
    expect(await store.latestChallenge(APPS.love.id, phone)).toMatchObject({
      createdAt: acceptedAt,
      expiresAt: acceptedAt + 10 * 60_000,
    });

    t = acceptedAt + 598_000;
    expect(await otp.verify(APPS.love.id, phone, "123456", "198.51.100.1")).toBe(true);
  });

  test("a slow provider send does not shorten the ten minutes after it accepts", async () => {
    let t = Date.UTC(2026, 9, 9, 15, 0, 0);
    const store = new MemoryPeopleStore();
    const otp = new OtpService(
      store,
      {
        name: "fake",
        send: async () => {
          t += 7_000;
          return { code: "123456" };
        },
      },
      { hashKey: "test-hash-key", now: () => t },
    );
    const phone = "+13125550102";

    expect(await otp.start(APPS.love, phone, "198.51.100.2", false)).toEqual({ ok: true });
    const acceptedAt = t;
    expect(await store.latestChallenge(APPS.love.id, phone)).toMatchObject({
      createdAt: acceptedAt,
      expiresAt: acceptedAt + 10 * 60_000,
    });

    t = acceptedAt + 598_000;
    expect(await otp.verify(APPS.love.id, phone, "123456", "198.51.100.2")).toBe(true);
  });

  test("a slow challenge write does not shorten the ten minutes after it is recorded", async () => {
    let t = Date.UTC(2026, 9, 9, 15, 0, 0);
    const store = new MemoryPeopleStore();
    const putChallenge = store.putChallenge.bind(store);
    store.putChallenge = async (...args: Parameters<typeof putChallenge>) => {
      t += 60_000;
      return putChallenge(...args);
    };
    const otp = new OtpService(
      store,
      { name: "fake", send: async () => ({ code: "123456" }) },
      { hashKey: "test-hash-key", now: () => t },
    );
    const phone = "+13125550103";

    expect(await otp.start(APPS.love, phone, "198.51.100.3", false)).toEqual({ ok: true });
    const recordedAt = t;
    expect(await store.latestChallenge(APPS.love.id, phone)).toMatchObject({
      createdAt: recordedAt,
      expiresAt: recordedAt + 10 * 60_000,
    });

    t = recordedAt + 598_000;
    expect(await otp.verify(APPS.love.id, phone, "123456", "198.51.100.3")).toBe(true);
  });
});
