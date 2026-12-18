import { describe, expect, test } from "vitest";
import { SessionService } from "../src/sessions.ts";
import { MemoryPeopleStore } from "../src/store.ts";

// A logout (or a fresh login, or an invalid Cloud proof) revokes the token the
// browser presented. If that token had already been rotated, the successor is
// the live credential, so revoking only the presented row leaves the session
// alive. Revocation must end the whole rotation chain, in both directions,
// without touching an unrelated session.
describe("session revocation ends the rotation chain", () => {
  const setup = () => {
    let now = Date.UTC(2026, 11, 14, 12, 0, 0);
    const store = new MemoryPeopleStore();
    const sessions = new SessionService(store, {
      secret: "test-session-secret",
      phoneHash: (e164) => e164,
      now: () => now,
      rotateMs: 0,
    });
    return { sessions, advance: (ms: number) => { now += ms; } };
  };

  test("revoking the pre-rotation token also ends its successor", async () => {
    const { sessions } = setup();
    const { token: oldToken } = await sessions.create("slop", "+15551234567", null);
    const rotated = await sessions.authenticate("slop", oldToken);
    expect(rotated?.rotated).toBe(true);
    const successor = rotated!.token;
    expect(successor).not.toBe(oldToken);

    const { token: unrelated } = await sessions.create("slop", "+15551234567", null);

    await sessions.revoke(oldToken);
    expect(await sessions.authenticate("slop", successor, false)).toBeUndefined();
    expect(await sessions.authenticate("slop", oldToken, false)).toBeUndefined();
    expect(await sessions.authenticate("slop", unrelated, false)).toBeDefined();
  });

  test("revoking the successor also ends the ancestor still in its grace window", async () => {
    const { sessions, advance } = setup();
    const { token: oldToken } = await sessions.create("slop", "+15557654321", null);
    const rotated = await sessions.authenticate("slop", oldToken);
    expect(rotated?.rotated).toBe(true);

    advance(1_000); // still inside the old token's 60-second grace window
    await sessions.revoke(rotated!.token);
    expect(await sessions.authenticate("slop", oldToken, false)).toBeUndefined();
    expect(await sessions.authenticate("slop", rotated!.token, false)).toBeUndefined();
  });
});
