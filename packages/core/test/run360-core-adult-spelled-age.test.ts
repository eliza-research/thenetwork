import { describe, expect, test } from "vitest";
import { parseAdult18PlusAnswer } from "../src/externalEvents.ts";

describe("core-adult-spelled-age", () => {
  test("core-adult-spelled-age", () => {
    { expect(parseAdult18PlusAnswer("eighteen")).toBe(true); expect(parseAdult18PlusAnswer("I am twenty-one")).toBe(true); expect(parseAdult18PlusAnswer("of age")).toBe(true); expect(parseAdult18PlusAnswer("legal age")).toBe(true); expect(parseAdult18PlusAnswer("affirmative")).toBe(true); }
    { expect(parseAdult18PlusAnswer("seventeen")).toBe(false); expect(parseAdult18PlusAnswer("not eighteen")).toBe(false); expect(parseAdult18PlusAnswer("yes")).toBe(true); }
  });
});
