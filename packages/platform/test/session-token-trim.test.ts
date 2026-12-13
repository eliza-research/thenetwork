import { describe, expect, test } from "vitest";
import { SessionService } from "../src/sessions.ts";
import { MemoryPeopleStore } from "../src/store.ts";
describe("SessionService token whitespace", () => {
  test("padded token authenticates and revokes", async () => {
    const now = Date.UTC(2026, 11, 13, 12);
    const service = new SessionService(new MemoryPeopleStore(), {
      secret: "test-secret", phoneHash: (e164) => e164, now: () => now,
    });
    const { token } = await service.create("slop", "+15551234567", null);
    const auth = await service.authenticate("slop", `  ${token}  `, false);
    expect(auth?.token).toBe(token);
    await service.revoke(` ${token} `);
    expect(await service.authenticate("slop", token, false)).toBeUndefined();
  });
});
