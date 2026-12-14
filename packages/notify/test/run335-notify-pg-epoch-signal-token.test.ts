import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("notify-pg-epoch-signal-token", () => {
  test("notify-pg-epoch-signal-token", () => {
    const source = readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8"); expect(source).toContain("r.outcome_at != null"); expect(source).toContain("r.redeemed_at != null"); expect(source).toContain("r.last_used_at != null");
    expect(source).toContain("class PgNotifyStore");
  });
});
