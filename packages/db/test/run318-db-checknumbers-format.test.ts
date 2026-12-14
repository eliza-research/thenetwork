import { describe, expect, test } from "vitest";
import { checkNumbers } from "../migrate.ts";

describe("db-checknumbers-format", () => {
  test("db-checknumbers-format", () => {
    expect(() => checkNumbers(["abcd_x"])).toThrow(/NNNN_name/);
    expect(() => checkNumbers(["0123"])).toThrow(/NNNN_name/);
    expect(() => checkNumbers(["0123_x", "0124_y"])).not.toThrow();
  });
});
