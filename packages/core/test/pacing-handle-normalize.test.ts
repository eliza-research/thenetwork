import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { normalizeContactValue, SuppressionSync } from "../src/pacing/index.ts";

describe("normalizeContactValue handle forms", () => {
  test("profile URL and prefixed forms normalize to the bare handle", () => {
    const bare = normalizeContactValue("handle", "@Sam_NYC", "instagram");
    expect(bare).toBe("instagram:sam_nyc");
    for (const raw of [
      "instagram.com/sam_nyc",
      "https://www.instagram.com/sam_nyc/",
      "https://instagram.com/sam_nyc?hl=en",
      "ig: sam_nyc",
      "instagram: @sam_nyc",
    ]) {
      expect(normalizeContactValue("handle", raw, "instagram")).toBe(bare);
    }
    expect(normalizeContactValue("handle", "https://www.tiktok.com/@sam.nyc")).toBe("tiktok:sam.nyc");
    expect(normalizeContactValue("handle", "https://www.reddit.com/user/sam-nyc/")).toBe("reddit:sam-nyc");
  });

  test("a suppression recorded from a profile URL matches the bare handle check", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 12, 0, 0));
    const key = { version: "v1", secret: "first-secret-key-at-least-32-bytes-long!" };
    const sync = new SuppressionSync({ clock, keys: [key] });
    sync.suppress({
      kind: "handle",
      value: "https://www.instagram.com/sam_nyc/",
      platform: "instagram",
      scope: "global",
      reason: "opt_out",
      source: "import",
    });
    expect(sync.check({ kind: "handle", value: "@sam_nyc", platform: "instagram" }).suppressed).toBe(true);
  });

  test("reserved profile paths and malformed handles are not contacts", () => {
    expect(normalizeContactValue("handle", "https://www.instagram.com/explore/", "instagram")).toBeNull();
    expect(normalizeContactValue("handle", "not a handle", "instagram")).toBeNull();
    expect(normalizeContactValue("handle", "https://www.tiktok.com/@sam_nyc", "instagram")).toBeNull();
  });
  test("alias platform argument is canonicalized in output", () => {
    expect(normalizeContactValue("handle", "@sam_nyc", "ig")).toBe("instagram:sam_nyc");
    expect(normalizeContactValue("handle", "@sam_nyc", "x")).toBe("twitter:sam_nyc");
  });
});
