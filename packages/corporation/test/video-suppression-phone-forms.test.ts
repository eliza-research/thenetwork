import { describe, expect, test } from "vitest";
import { VideoOutreachEngine } from "../src/video-outreach.ts";

describe("video outreach suppression list phone forms", () => {
  test("a US number suppressed in one spelling matches the others", () => {
    const engine = new VideoOutreachEngine();
    engine.addToSuppressionList("+1 (415) 555-0142");
    expect(engine.isSuppressed("415-555-0142")).toBe(true);
    expect(engine.isSuppressed("14155550142")).toBe(true);
    expect(engine.isSuppressed("001 415 555 0142")).toBe(true);
    expect(engine.isSuppressed("+1 415 555 0143")).toBe(false);
  });

  test("an international number suppressed with 00 matches the plus form", () => {
    const engine = new VideoOutreachEngine();
    engine.addToSuppressionList("0044 20 7946 0958");
    expect(engine.isSuppressed("+44 20 7946 0958")).toBe(true);
    expect(engine.isSuppressed("+44 20 7946 0959")).toBe(false);
  });

  test("names and emails keep their existing matching", () => {
    const engine = new VideoOutreachEngine();
    engine.addToSuppressionList("José");
    engine.addToSuppressionList("Alice@Example.com");
    expect(engine.isSuppressed("josé")).toBe(true);
    expect(engine.isSuppressed("alice@example.com")).toBe(true);
    expect(engine.isSuppressed("alice+promo@example.com")).toBe(false);
  });
});
