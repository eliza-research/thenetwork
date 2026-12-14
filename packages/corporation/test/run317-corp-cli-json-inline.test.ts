import { describe, expect, test } from "vitest";
import { parseCliArgs } from "../src/cli.ts";

describe("corp-cli-json-inline", () => {
  test("corp-cli-json-inline", () => {
    expect(parseCliArgs(["--json=true"])).toMatchObject({ json: true });
  });
});
