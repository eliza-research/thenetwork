import { describe, expect, test } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("core-event-age-nonstring-fields", () => {
  test("core-event-age-nonstring-fields", () => {
    expect(listedEventMinimumAge({ title: "Rooftop social 21+", description: 42, tags: [null, "adults only"] } as never)).toBe(21); expect(listedEventMinimumAge({ title: undefined, tags: "18+" } as never)).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club" })).toBe(0); expect(listedEventMinimumAge({ title: "Wine tasting 21+" })).toBe(21);
  });
});
