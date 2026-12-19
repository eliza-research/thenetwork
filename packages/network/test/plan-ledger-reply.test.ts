import { describe, expect, test } from "vitest";
import { planLedger } from "../src/plans.ts";

describe("planLedger replies", () => {
  test("a reply stamped in the same millisecond as the invite counts as its reply", () => {
    const [entry] = planLedger("mem_1" as never, [1_000], [1_000]);
    expect(entry?.repliedAt).toBe(1_000);
  });
  test("an earlier reply still does not count", () => {
    const [entry] = planLedger("mem_1" as never, [1_000], [999]);
    expect(entry?.repliedAt).toBeUndefined();
  });
});
