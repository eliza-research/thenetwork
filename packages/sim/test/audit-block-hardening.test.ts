import { describe, expect, it } from "vitest";
import { awaitFirstSocketMessage, isPostgresUnavailableError } from "../blocks/audit.ts";

describe("sim audit block hardening", () => {
  it("classifies only real Postgres unavailability as skippable, not schema or migration errors", () => {
    expect(isPostgresUnavailableError(Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }))).toBe(true);
    expect(isPostgresUnavailableError(new Error("pg_ctl failed: did not start"))).toBe(true);
    expect(isPostgresUnavailableError(new Error('relation "network.members" does not exist'))).toBe(false);
    expect(isPostgresUnavailableError(new Error("syntax error at or near MIGRATION"))).toBe(false);
  });

  it("rejects promptly on premature close or timeout in awaitFirstSocketMessage", async () => {
    const target = new EventTarget();
    const pendingClose = awaitFirstSocketMessage(target as unknown as WebSocket, 500);
    target.dispatchEvent(new Event("close"));
    await expect(pendingClose).rejects.toThrow(/closed before initial message/);

    const silent = new EventTarget();
    await expect(awaitFirstSocketMessage(silent as unknown as WebSocket, 30)).rejects.toThrow(/timed out/);

    const okTarget = new EventTarget();
    const pendingOk = awaitFirstSocketMessage(okTarget as unknown as WebSocket, 500);
    okTarget.dispatchEvent(new Event("message"));
    await expect(pendingOk).resolves.toBeUndefined();
  });
});
