import { describe, expect, test } from "vitest";
import { SessionService } from "../src/sessions.ts";

describe("platform-session-create-expired", () => {
  test("platform-session-create-expired", async () => {
    let stored = 0; const store = { putSession: async () => { stored++; } } as never; const svc = new SessionService(store, { secret: "s", phoneHash: (e: string) => e, now: () => 100000 }); await expect(svc.create("ntwrk" as never, "+15551234567", null, null, 100000, 50000)).rejects.toThrow(); expect(stored).toBe(0);
    const ok = await svc.create("ntwrk" as never, "+15551234567", null); expect(ok.token.length).toBeGreaterThan(10); expect(stored).toBe(1);
  });
});
