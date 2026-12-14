import { describe, expect, test } from "vitest";
import { checkNumbers } from "../migrate.ts";

describe("db-checknumbers-range", () => {
  test("db-checknumbers-range", async () => {
    expect(() => checkNumbers(["0000_early"])).toThrow(/0003-9000/);
    expect(() => checkNumbers(["9006_late"])).toThrow(/0003-9000/);
    expect(() => checkNumbers(["0123_fine"])).not.toThrow();
  });
});
