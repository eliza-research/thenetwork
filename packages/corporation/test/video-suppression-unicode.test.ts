import { describe, expect, test } from "vitest";
import { VideoOutreachEngine } from "../src/video-outreach.ts";

describe("video outreach suppression list unicode names", () => {
  test("a non-ASCII name is stored and matched", () => {
    const engine = new VideoOutreachEngine();
    engine.addToSuppressionList("王小明");
    expect(engine.isSuppressed("王小明")).toBe(true);
    expect(engine.isSuppressed("李小明")).toBe(false);
  });
  test("accented and unaccented names do not collide", () => {
    const engine = new VideoOutreachEngine();
    engine.addToSuppressionList("José");
    expect(engine.isSuppressed("josé")).toBe(true);
    expect(engine.isSuppressed("Jos")).toBe(false);
  });
});
