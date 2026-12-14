import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";

describe("mcp-apps-cities-copy", () => {
  test("mcp-apps-cities-copy", () => {
    const apps = defaultApps(); (apps.slop.cities as string[]).push("atlantis" as never);
    expect(defaultApps().slop.cities).not.toContain("atlantis");
    expect(apps.peon.cities).not.toContain("atlantis");
  });
});
