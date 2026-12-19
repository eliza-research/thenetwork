import { describe, expect, test } from "vitest";
import { recordField } from "../src/api/client.ts";

describe("recordField", () => {
  test("an absent __proto__ field is not a present record", () => {
    expect(recordField({}, "__proto__")).toBeUndefined();
    expect(recordField({}, "missing")).toBeUndefined();
  });
  test("an own record field still reads", () => {
    expect(recordField({ a: { b: 1 } }, "a")).toEqual({ b: 1 });
    expect(recordField({ a: 1 }, "a")).toBeUndefined();
  });
});
