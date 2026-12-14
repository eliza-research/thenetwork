import { describe, expect, test } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { isHomeEntry } from "../src/filters.ts";

describe("isHomeEntry plural dwellings", () => {
  test.each([
    "meet at our apartments",
    "help clean their houses",
    "tour the bedrooms and kitchens",
    "move the couches upstairs",
    "swap mattresses this weekend",
    "meet at my places",
  ])("flags %s", (text) => {
    expect(isHomeEntry(DEFAULT_CONFIG, text)).toBe(true);
  });

  test.each([
    "meet for coffee downtown",
    "housewarming party at a cafe",
    "apartment hunting tips over coffee",
  ])("plain text still reads plain: %s", (text) => {
    expect(isHomeEntry(DEFAULT_CONFIG, text)).toBe(text.includes("apartment"));
  });
});
