import { describe, expect, test } from "vitest";
import { landingDescriptionFor } from "../src/content/landing.ts";

describe("ui-landing-description-frozen", () => {
  test("ui-landing-description-frozen", () => {
    expect(Object.isFrozen(landingDescriptionFor)).toBe(true);
    expect(landingDescriptionFor.Ntwrk).toContain("network");
  });
});
