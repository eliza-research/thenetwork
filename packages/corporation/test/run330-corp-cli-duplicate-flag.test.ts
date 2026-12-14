import { describe, expect, test } from "vitest";
import { parseCliArgs } from "../src/cli.ts";

describe("corp-cli-duplicate-flag", () => {
  test("corp-cli-duplicate-flag", () => {
    expect(() => parseCliArgs(["--days", "10", "--days=20"])).toThrow(/Duplicate/); expect(() => parseCliArgs(["--json", "--json"])).toThrow(/Duplicate/);
    expect(parseCliArgs(["--days", "10", "--json"])).toMatchObject({ days: 10, json: true });
  });
});
