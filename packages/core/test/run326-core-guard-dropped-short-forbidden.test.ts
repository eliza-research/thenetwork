import { describe, expect, test } from "vitest";
import { LeakGuard } from "../src/guard.ts";

describe("core-guard-dropped-short-forbidden", () => {
  test("core-guard-dropped-short-forbidden", () => {
    expect(new LeakGuard({ forbidden: ["rock music"], contacts: false }).dropped).toHaveLength(1);
    expect(new LeakGuard({ forbidden: ["going through a divorce"], contacts: false }).dropped).toHaveLength(0);
  });
});
