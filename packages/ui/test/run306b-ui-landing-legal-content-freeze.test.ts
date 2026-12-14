import { describe, expect, test } from "vitest";
import { landingDescriptionFor } from "../src/content/landing.ts";
import { privacyFor, termsFor } from "../src/content/legal/index.ts";

describe("ui landing/legal content", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(landingDescriptionFor)).toBe(true);
    expect(Object.isFrozen(privacyFor)).toBe(true);
    expect(Object.isFrozen(termsFor)).toBe(true);
  });
});
