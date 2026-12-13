import { describe, expect, test } from "vitest";
import { PUBLIC_VENUE } from "../src/packs/dating/plan.ts";

describe("public venue freeze", () => {
  test("the venue table and entries are frozen", () => {
    expect(Object.isFrozen(PUBLIC_VENUE)).toBe(true);
    expect(Object.isFrozen(PUBLIC_VENUE.coffee)).toBe(true);
    expect(() => (PUBLIC_VENUE.coffee as { venue: string }).venue = "my place").toThrow();
    expect(PUBLIC_VENUE.coffee?.venue).toBe("a cafe");
  });
});
