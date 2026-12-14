import { describe, expect, test } from "vitest";
import { parseYoutubeRss } from "../src/discovery.ts";

const feedWithViews = (views: string) =>
  `<?xml version="1.0"?><feed><title>NYC Vox</title><entry>` +
  `<yt:videoId>vid1</yt:videoId><title>Street interview in SoHo</title>` +
  `<link href="https://youtube.com/watch?v=vid1"/>` +
  `<media:statistics views="${views}"/></entry></feed>`;

describe("parseYoutubeRss views attribute", () => {
  test("keeps a plain non-negative integer view count", () => {
    const [lead] = parseYoutubeRss(feedWithViews("5000"), "2026-12-14T00:00:00.000Z");
    expect(lead?.rawMeta.views).toBe(5000);
  });

  test("malformed view counts fall back to 0 instead of NaN, negative, or partial parses", () => {
    for (const views of ["abc", "-5", "5000abc", "5.5", "9".repeat(400)]) {
      const [lead] = parseYoutubeRss(feedWithViews(views), "2026-12-14T00:00:00.000Z");
      expect(lead?.rawMeta.views).toBe(0);
      expect(lead?.summary).not.toContain("NaN");
    }
  });
});
