import { describe, expect, test } from "vitest";
import { parseCliArgs } from "../src/cli.ts";

describe("corp-cli-days-plus-sign", () => {
  test("corp-cli-days-plus-sign", () => {
    expect(parseCliArgs(["--days", "+30"])).toMatchObject({ days: 30 });
    expect(parseCliArgs(["--days", "30"])).toMatchObject({ days: 30 });
    expect(() => parseCliArgs(["--days", "0"])).toThrow("days");
  });
});
