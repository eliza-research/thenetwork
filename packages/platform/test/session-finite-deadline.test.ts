import { describe, expect, test } from "vitest";
import { SessionService } from "../src/sessions.ts";

const NOW = Date.UTC(2026, 11, 13, 12);

function service() {
  const stored: unknown[] = [];
  const store = { putSession: async (s: unknown) => { stored.push(s); } };
  return { stored, svc: new SessionService(store as never, { secret: "test-secret", phoneHash: (e: string) => e, now: () => NOW }) };
}

describe("session deadline finiteness", () => {
  test("NaN startedAt and cap still expire", async () => {
    const { svc } = service();
    const { session } = await svc.create("ntwrk", "+12125550101", null, null, NaN, NaN);
    expect(session.startedAt).toBe(NOW);
    expect(Number.isFinite(session.expiresAt)).toBe(true);
    expect(session.expiresAt).toBeGreaterThan(NOW);
  });
  test("Infinity cap does not extend past the normal deadline", async () => {
    const { svc } = service();
    const capped = await svc.create("ntwrk", "+12125550101", null, null, NOW, Infinity);
    const plain = await svc.create("ntwrk", "+12125550101", null, null, NOW);
    expect(capped.session.expiresAt).toBe(plain.session.expiresAt);
  });
});
