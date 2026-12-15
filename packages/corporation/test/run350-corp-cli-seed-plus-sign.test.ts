import { describe, expect, test } from "vitest";
import { parseCliArgs } from "../src/cli.ts";

describe("corp-cli-seed-plus-sign", () => {
  test("corp-cli-seed-plus-sign", () => {
    expect(parseCliArgs(["--seed=+13"])).toMatchObject({ seed: 13 });
    expect(parseCliArgs(["--seed=13"])).toMatchObject({ seed: 13 });
    expect(() => parseCliArgs(["--seed=13x"])).toThrow("seed");
  });
});
