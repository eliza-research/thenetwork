import { describe, expect, test } from "vitest";
import { Accounts } from "../src/accounts.ts";
describe("Accounts e164 trimming", () => {
  test("a padded number hashes, resolves and ban-checks like the clean one", async () => {
    const bannedHashes: string[] = [];
    const store = {
      findPhone: async (e164: string) => e164 === "+12125550144" ? { e164, personId: "p1", hold: null, lastSeenAt: null } : undefined,
      getPerson: async (id: string) => id === "p1" ? { id: "p1", deletedAt: null } : undefined,
      isBanned: async (hash: string) => { bannedHashes.push(hash); return true; },
    };
    const accounts = new Accounts(store as never, { hashKey: "test-hash-key", apps: () => undefined } as never);
    expect(accounts.phoneHash(" +12125550144 ")).toBe(accounts.phoneHash("+12125550144"));
    expect(accounts.noticeHash(" +12125550144 ")).toBe(accounts.noticeHash("+12125550144"));
    expect((await accounts.personFor(" +12125550144 "))?.id).toBe("p1");
    expect(await accounts.banned(" +12125550144 ")).toBe(true);
    expect(bannedHashes).toEqual([accounts.phoneHash("+12125550144")]);
  });
});
