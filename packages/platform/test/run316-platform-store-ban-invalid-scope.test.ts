import { describe, expect, test } from "vitest";
import { MemoryPeopleStore } from "../src/store.ts";

describe("platform-store-ban-invalid-scope", () => {
  test("platform-store-ban-invalid-scope", () => {
    const s = new MemoryPeopleStore();
    await expect(s.ban({ id: "b1", scope: "device" as never, personId: null, phoneHash: "h", reason: "r", reportId: null, bannedBy: "staff", at: 1 })).rejects.toThrow();
    await expect(s.isBanned("h")).resolves.toBe(false);
  });
});
