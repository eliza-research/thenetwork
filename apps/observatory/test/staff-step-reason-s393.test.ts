import { describe, expect, test } from "vitest";
import { reasonOf } from "../src/staffSteps.ts";

describe("staff step audit reason", () => {
  test("a blank reason does not shadow a real note", () => {
    expect(reasonOf({ reason: "", note: "real note" })).toBe("real note");
    expect(reasonOf({ reason: "  ", note: " padded " })).toBe("padded");
    expect(reasonOf({ reason: "first", note: "second" })).toBe("first");
    expect(reasonOf({ note: "only" })).toBe("only");
    expect(reasonOf({ reason: "  " })).toBeUndefined();
    expect(reasonOf(undefined)).toBeUndefined();
  });
});
