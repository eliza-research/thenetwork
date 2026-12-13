import { describe, expect, test } from "vitest";
import { PgPeopleStore } from "../src/pg-store.ts";
describe("PgPeopleStore OTP challenge trimming", () => {
  test("padded values reach SQL trimmed", async () => {
    const calls: unknown[][] = [];
    const sql = Object.assign((_s: TemplateStringsArray, ...values: unknown[]) => { calls.push(values); return Promise.resolve([{ id: 7, count: 1 }]); },
      { array: (v: unknown) => v, begin: async (fn: (tx: unknown) => Promise<unknown>) => fn(sql) }) as never;
    const store = new PgPeopleStore(sql);
    await store.putChallenge({ app: "ntwrk", e164: " +12125550101 ", provider: " twilio ", providerRef: " ref1 ", providerChatId: " chat1 ", codeHash: " hash1 ", attempts: 0, createdAt: 1, expiresAt: 2, consumedAt: null } as never);
    await store.latestChallenge("ntwrk" as never, " +12125550101 ");
    await store.claimAttempt(" 7 ", 3, 1);
    await store.consumeChallenge(" 7 ", 1);
    const flat = calls.flat(3).map(String);
    expect(flat.some((v) => v !== v.trim())).toBe(false);
  });
});
