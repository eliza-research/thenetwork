import { describe, expect, test } from "vitest";
import { privacyFor, termsFor } from "../src/content/legal/index.ts";

describe("ui-legal-maps-frozen", () => {
  test("ui-legal-maps-frozen", () => {
    expect(Object.isFrozen(privacyFor)).toBe(true); expect(Object.isFrozen(termsFor)).toBe(true);
    expect(privacyFor.Ntwrk.title).toBeTruthy(); expect(termsFor.Slop.title).toBeTruthy();
  });
});
