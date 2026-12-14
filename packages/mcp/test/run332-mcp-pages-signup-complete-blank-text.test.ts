import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts"; import { signupCompletePage } from "../src/pages.ts";

describe("mcp-pages-signup-complete-blank-text", () => {
  test("mcp-pages-signup-complete-blank-text", async () => {
    const app = defaultApps().ntwrk; const blank = await signupCompletePage(app, "   ").text(); expect(blank).toContain("Go back to your assistant");
    const custom = await signupCompletePage(app, "All set, friend.").text(); expect(custom).toContain("All set, friend.");
  });
});
