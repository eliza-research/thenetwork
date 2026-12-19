import { describe, expect, test } from "vitest";
import { SessionService, tokenHash } from "../src/sessions.ts";

const NOW = Date.UTC(2026, 10, 2, 14, 0, 0);
const DAY = 86_400_000;
const SECRET = "session-rotation-unbound-test-secret";

describe("SessionService rotation person binding", () => {
  test("a session unbound after the caller read it rotates unbound, not back to the stale person", async () => {
    const token = "x".repeat(43);
    const old = {
      tokenHash: tokenHash(token, SECRET),
      app: "ntwrk",
      e164: "+12125550102",
      personId: "person-a",
      createdAt: NOW - 2 * DAY,
      startedAt: NOW - 2 * DAY,
      expiresAt: NOW + 30 * DAY,
      rotatedFrom: null,
      revokedAt: null,
    };
    let stored: typeof old | undefined;
    const store = {
      getSession: async () => ({ ...old }),
      isBanned: async () => false,
      findPhone: async () => undefined,
      // The row at rotation time: attachPerson has ended the binding since the read.
      rotateSession: async (_hash: string, _e164: string, _revokeAt: number, decide: (current: unknown) => typeof old | undefined) => {
        stored = decide({ ...old, personId: null });
      },
    };
    const service = new SessionService(store as never, {
      secret: SECRET,
      phoneHash: (e164: string) => e164,
      now: () => NOW,
    });

    const result = await service.authenticate("ntwrk", token);

    expect(result?.rotated).toBe(true);
    expect(result?.session.personId).toBeNull();
    expect(stored?.personId).toBeNull();
  });
});
