import { describe, expect, test } from "vitest";
import { recordField } from "../src/api/client.ts";

describe("ui-recordfield-proto", () => {
  test("ui-recordfield-proto", () => {
    expect(recordField({}, "__proto__")).toBeUndefined();
    expect(recordField({ a: { b: 1 } }, "a")).toEqual({ b: 1 });
  });
});
