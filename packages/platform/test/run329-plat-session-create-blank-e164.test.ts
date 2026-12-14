import { describe, expect, test } from "vitest";
import { SessionService } from "../src/sessions.ts";

describe("plat-session-create-blank-e164", () => {
  test("plat-session-create-blank-e164", async () => {
    const store = { putSession: async () => {} }; const service = new SessionService(store as never, { secret: "secret", phoneHash: (e: string) => e }); await expect(service.create("ntwrk" as never, "  ", null)).rejects.toThrow();
    const store2 = { putSession: async () => {} }; const service2 = new SessionService(store2 as never, { secret: "secret", phoneHash: (e: string) => e }); const made = await service2.create("ntwrk" as never, "+12125550101", null); expect(made.token.length).toBeGreaterThan(10);
  });
});
