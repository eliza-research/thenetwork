import { describe, expect, test } from "vitest";
import { checkNumbers } from "../migrate.ts";

describe("db-checknumbers-shape", () => {
  test("db-checknumbers-shape", () => {
    expect(() => checkNumbers(null as never)).toThrow(/migration ids/); expect(() => checkNumbers([123] as never)).toThrow(/migration ids/);
    expect(() => checkNumbers(["0003_probe", "0004_probe"])).not.toThrow();
  });
});
