import { describe, expect, test } from "vitest";
import { opportunityKey } from "../src/attention.ts";
const ids = (...xs: string[]) => xs as never[];

describe("opportunityKey", () => {
  test("the same participant set keys the same however often a member is listed", () => {
    expect(opportunityKey(ids("a", "a", "b"))).toBe(opportunityKey(ids("b", "a")));
    expect(opportunityKey(ids("a", "b", "a", "b"))).toBe(opportunityKey(ids("a", "b")));
  });

  test("different participant sets keep different keys", () => {
    expect(opportunityKey(ids("a", "b"))).not.toBe(opportunityKey(ids("a", "c")));
    expect(opportunityKey(ids("a"))).not.toBe(opportunityKey(ids("a", "b")));
  });
});
