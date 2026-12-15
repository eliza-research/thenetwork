import { describe, expect, test } from "vitest";
import { parseCliArgs } from "../src/cli.ts";

describe("corp-cli-json-false", () => {
  test("corp-cli-json-false", () => {
    expect(parseCliArgs(["--json=false"])).toMatchObject({ json: false });
    expect(parseCliArgs(["--json=true"])).toMatchObject({ json: true });
    expect(parseCliArgs(["--json"])).toMatchObject({ json: true });
    expect(() => parseCliArgs(["--json=maybe"])).toThrow("Unknown option");
  });
});
