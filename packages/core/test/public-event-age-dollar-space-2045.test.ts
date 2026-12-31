import { describe, expect, test } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("listedEventMinimumAge spaced dollar prices", () => {
  test("a price written with a space after the dollar sign sets no age floor", () => {
    expect(listedEventMinimumAge({ title: "Tickets $ 18-up" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Cover $ 21 plus" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Cover $ 21+" })).toBe(0);
  });

  test("the same phrases without a dollar sign still set the age floor", () => {
    expect(listedEventMinimumAge({ title: "18-up party" })).toBe(18);
    expect(listedEventMinimumAge({ title: "21 plus party" })).toBe(21);
  });
});
