import { describe, expect, test } from "vitest";
import { VideoOutreachEngine } from "../src/video-outreach.ts";

describe("video outreach suppression list", () => {
  test("one phone number in +1, 1- and bare forms is one suppression entry", () => {
    const engine = new VideoOutreachEngine();
    engine.addToSuppressionList("+1 (212) 555-0101");
    expect(engine.isSuppressed("212-555-0101")).toBe(true);
    expect(engine.isSuppressed("1-212-555-0101")).toBe(true);
    expect(engine.isSuppressed("+12125550101")).toBe(true);
    expect(engine.isSuppressed("212-555-0102")).toBe(false);
  });

  test("non-phone identifiers still normalise as before", () => {
    const engine = new VideoOutreachEngine();
    engine.addToSuppressionList("Person@Example.com");
    expect(engine.isSuppressed("person@example.com")).toBe(true);
    expect(engine.isSuppressed("other@example.com")).toBe(false);
  });
});
