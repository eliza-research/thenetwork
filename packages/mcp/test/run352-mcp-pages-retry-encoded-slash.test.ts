import { describe, expect, test } from "vitest";
import { messagePage } from "../src/pages.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-pages-retry-encoded-slash", () => {
  test("mcp-pages-retry-encoded-slash", async () => {
    const app = defaultApps().ntwrk;
    const page = messagePage(app, "Please try again", "Try again.", 400, "/%2f%2fevil.example");
    const html = await page.text();
    expect(html).not.toContain("evil.example");
    const ok = messagePage(app, "Please try again", "Try again.", 400, "/join");
    expect(await ok.text()).toContain("/join");
  });
});
