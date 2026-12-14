import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { messagePage } from "../src/pages.ts";

describe("mcp-retry-encoded-slash", () => {
  test("mcp-retry-encoded-slash", async () => {
    const app = defaultApps().ntwrk;
    const bad = await messagePage(app, "Please try again", "Try again.", 400, "/%2f%2fevil.example").text();
    expect(bad).not.toContain("evil.example");
    const good = await messagePage(app, "Please try again", "Try again.", 400, "/oauth/authorize").text(); expect(good).toContain("/oauth/authorize");
  });
});
