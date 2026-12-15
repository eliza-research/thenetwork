import { describe, expect, test } from "vitest";
import { parseCliArgs } from "../src/cli.ts";

describe("corp-cli-seed-leading-zero", () => {
  test("corp-cli-seed-leading-zero", () => {
    const opts = parseCliArgs(["--seed", "007"]);
    expect("seed" in opts && opts.seed).toBe(7);
    expect(() => parseCliArgs(["--seed", "7.5"])).toThrow("seed");
  });
});
