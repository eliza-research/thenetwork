import { describe, expect, test } from "vitest";
import { readPublicEvents } from "../service/public-events.ts";

describe("readPublicEvents city", () => {
  test("a blank city falls back to the default city", async () => {
    const seen: unknown[] = [];
    const sql = (_strings: unknown, ...values: unknown[]) => {
      seen.push(...values);
      return Promise.resolve([]);
    };
    await expect(readPublicEvents(sql as never, 1_700_000_000_000, "   ")).resolves.toEqual([]);
    expect(seen).toContain("nyc");
    expect(seen).not.toContain("");
  });
  test("a named city is still read as itself", async () => {
    const seen: unknown[] = [];
    const sql = (_strings: unknown, ...values: unknown[]) => {
      seen.push(...values);
      return Promise.resolve([]);
    };
    await readPublicEvents(sql as never, 1_700_000_000_000, " SF ");
    expect(seen).toContain("sf");
  });
});
