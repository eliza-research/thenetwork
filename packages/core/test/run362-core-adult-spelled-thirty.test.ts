import { describe, expect, test } from "vitest";
import { parseAdult18PlusAnswer } from "../src/externalEvents.ts";

describe("core-adult-spelled-thirty", () => {
  test("core-adult-spelled-thirty", () => {
    { expect(parseAdult18PlusAnswer("thirty")).toBe(true); expect(parseAdult18PlusAnswer("I am thirty")).toBe(true); expect(parseAdult18PlusAnswer("twenty-two")).toBe(true); expect(parseAdult18PlusAnswer("in my thirties")).toBe(true); expect(parseAdult18PlusAnswer("senior citizen")).toBe(true); }
    { expect(parseAdult18PlusAnswer("seventeen")).toBe(false); expect(parseAdult18PlusAnswer("yes")).toBe(true); }
  });
});
