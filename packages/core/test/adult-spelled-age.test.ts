import { describe, expect, test } from "vitest";
import { parseAdult18PlusAnswer } from "../src/externalEvents.ts";

describe("parseAdult18PlusAnswer spelled adult ages", () => {
  test("reads a spelled adult age like its digits", () => {
    expect(parseAdult18PlusAnswer("I'm twenty-five")).toBe(true);
    expect(parseAdult18PlusAnswer("I am eighteen")).toBe(true);
    expect(parseAdult18PlusAnswer("twenty one years old")).toBe(true);
    expect(parseAdult18PlusAnswer("age: twenty-one")).toBe(true);
    expect(parseAdult18PlusAnswer("over eighteen")).toBe(true);
    expect(parseAdult18PlusAnswer("I'm 25")).toBe(true);
  });

  test("still fails closed on a minor, a third person, or a past age", () => {
    expect(parseAdult18PlusAnswer("I'm seventeen")).toBe(false);
    expect(parseAdult18PlusAnswer("not eighteen")).toBe(false);
    expect(parseAdult18PlusAnswer("my daughter is twenty-five")).toBe(false);
    expect(parseAdult18PlusAnswer("twenty-five years ago")).toBe(false);
  });
});
