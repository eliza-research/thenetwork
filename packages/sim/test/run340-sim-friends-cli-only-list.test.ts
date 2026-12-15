import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("sim-friends-cli-only-list", () => {
  test("sim-friends-cli-only-list", () => {
    const source = readFileSync(new URL("../src/apps/friends/cli.ts", import.meta.url), "utf8"); expect(source).toContain("--only must name friends arms"); expect(source).toContain("trim().toLowerCase()");
    expect(source).toContain("ARMS");
  });
});
