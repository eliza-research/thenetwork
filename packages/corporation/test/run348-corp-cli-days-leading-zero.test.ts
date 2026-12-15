import { describe, expect, test } from "vitest";
import { parseCliArgs } from "../src/cli.ts";

describe("corp-cli-days-leading-zero", () => {
  test("corp-cli-days-leading-zero", () => {
    expect(parseCliArgs(["--days", "090"])).toMatchObject({ days: 90 });
    expect(parseCliArgs(["--days=007"])).toMatchObject({ days: 7 });
    expect(() => parseCliArgs(["--days", "9.5"])).toThrow("Invalid --days");
  });
});
