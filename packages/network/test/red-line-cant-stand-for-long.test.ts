import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";

describe("extractRedLineTags can't stand for long", () => {
  test("can't stand for long reads as low walking like can't walk far", () => {
    expect(extractRedLineTags("I can't walk far")).toContain("low_walking");
    expect(extractRedLineTags("I can't stand for long")).toContain("low_walking");
    expect(extractRedLineTags("I cannot stand for long periods")).toContain("low_walking");
  });

  test("being able to stand and a liked walk stay unread", () => {
    expect(extractRedLineTags("I can stand for long")).not.toContain("low_walking");
    expect(extractRedLineTags("I like standing for long walks")).not.toContain("low_walking");
    expect(extractRedLineTags("minimal walking please")).toContain("low_walking");
  });
});
