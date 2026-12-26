import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { APPS } from "../src/apps.ts";
import { PgPeopleStore } from "../src/pg-store.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";

// spec/otpLimits.md: the ten minutes run from when the accepted challenge is
// recorded. On Postgres the insert and the restamp are one transaction, so a
// concurrent reader never sees the pre-send stamps and a failed restamp leaves
// no challenge behind with a shortened expiry.
describe.skipIf(!pgAvailable)("OTP challenge recording (Postgres)", () => {
  let url: string, store: PgPeopleStore;
  beforeAll(async () => {
    url = await migratedDb("otp_lifetime");
    store = new PgPeopleStore(url);
  }, 120_000);
  afterAll(async () => { await store?.close(); if (url) await dropDb(url); });

  const challenge = (e164: string, at: number) => ({
    app: APPS.love.id, e164, provider: "fake", providerRef: null, codeHash: "hash",
    attempts: 0, createdAt: at, expiresAt: at + 10 * 60_000, consumedAt: null,
  });

  test("the recorded stamps come from the stamp taken as the write completes", async () => {
    const sentAt = Date.UTC(2026, 9, 9, 15, 0, 0);
    const recordedAt = sentAt + 60_000;
    const phone = "+13125550201";
    await store.putChallenge(challenge(phone, sentAt), () => ({ createdAt: recordedAt, expiresAt: recordedAt + 10 * 60_000 }));
    expect(await store.latestChallenge(APPS.love.id, phone)).toMatchObject({
      createdAt: recordedAt,
      expiresAt: recordedAt + 10 * 60_000,
    });
  });

  test("a failed restamp leaves no challenge recorded with the pre-send stamps", async () => {
    const sentAt = Date.UTC(2026, 9, 9, 15, 0, 0);
    const phone = "+13125550202";
    await expect(store.putChallenge(challenge(phone, sentAt), () => { throw new Error("stamp failed"); }))
      .rejects.toThrow("stamp failed");
    expect(await store.latestChallenge(APPS.love.id, phone)).toBeUndefined();
  });
});
