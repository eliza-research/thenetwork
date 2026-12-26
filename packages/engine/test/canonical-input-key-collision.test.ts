import { describe, expect, test } from "vitest";
import { canonicalInput } from "../src/engine.ts";

const canon = (members: unknown[]) => (canonicalInput({ members } as never) as { members: unknown[] }).members;

describe("canonicalInput ordering", () => {
  test("a string entry and an object entry never share a sort key", () => {
    const forward = canon(["0|x", { id: "x", v: 1 }]);
    const reversed = canon([{ id: "x", v: 1 }, "0|x"]);
    expect(forward).toEqual(reversed);
  });
  test("null and number entries sort without throwing", () => {
    expect(canon([null, 2, "a"])).toEqual(canon(["a", 2, null]));
  });
});
