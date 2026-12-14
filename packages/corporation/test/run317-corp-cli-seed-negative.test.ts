import { describe, expect, test } from "vitest";
import { parseCliArgs } from "../src/cli.ts";

describe("corp-cli-seed-negative", () => {
  test("corp-cli-seed-negative", () => {
    expect(parseCliArgs(["--seed", "-5"])).toMatchObject({ seed: -5 });
  });
});
