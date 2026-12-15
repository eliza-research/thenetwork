import { describe, expect, it } from "vitest";
import { createPublicEventRefresh } from "./public-events.ts";

function fakeSql(unlockError: Error | undefined) {
  const lease = Object.assign(
    async (strings: TemplateStringsArray) => {
      const query = strings.join("?");
      if (query.includes("pg_try_advisory_lock")) return [{ locked: true }];
      if (query.includes("max(checked_at)")) return [{ checked_at: null }];
      if (query.includes("pg_advisory_unlock")) {
        if (unlockError) throw unlockError;
        return [{ pg_advisory_unlock: true }];
      }
      throw new Error(`unexpected query: ${query}`);
    },
    { release: () => {} },
  );
  return { reserve: async () => lease } as never;
}

describe("public event refresh unlock failures", () => {
  it("reports the scan failure, not a later unlock failure", async () => {
    const refresh = createPublicEventRefresh({
      sql: fakeSql(new Error("unlock failed")),
      clock: { now: () => 1_700_000_000_000 } as never,
      request: (async () => {
        throw new Error("scan failed");
      }) as never,
    });
    await expect(refresh()).rejects.toThrow("scan failed");
  });

  it("still surfaces an unlock failure after a completed refresh check", async () => {
    const refresh = createPublicEventRefresh({
      sql: fakeSql(new Error("unlock failed")),
      clock: { now: () => 1_700_000_000_000 } as never,
      request: (async () => {
        throw new Error("scan failed");
      }) as never,
    });
    // The first attempt fails in the scan and is reported as such; the
    // retry wait then makes the next call complete as not_due, and its
    // unlock failure is the only failure left to report.
    await expect(refresh()).rejects.toThrow("scan failed");
    await expect(refresh()).rejects.toThrow("unlock failed");
  });
});
