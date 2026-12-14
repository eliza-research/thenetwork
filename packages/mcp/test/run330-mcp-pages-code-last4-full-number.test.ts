import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { codePage } from "../src/pages.ts";

describe("mcp-pages-code-last4-full-number", () => {
  test("mcp-pages-code-last4-full-number", async () => {
    const app = defaultApps().ntwrk; const html = await codePage(app, "rid", "+12125550101").text(); expect(html).not.toContain("2125550101"); expect(html).toContain("0101");
    const html2 = await codePage(app, "rid", "0123").text(); expect(html2).toContain("0123");
  });
});
