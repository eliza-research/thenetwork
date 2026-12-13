import { describe, expect, test } from "vitest";
import { isBareNoText } from "../src/inbound-classifier.ts";

describe("bare no can do", () => {
  test("no can do forms read as bare no", () => {
    expect(isBareNoText("no can do")).toBe(true);
    expect(isBareNoText("sorry, no can do")).toBe(true);
    expect(isBareNoText("No can do, sorry!")).toBe(true);
    expect(isBareNoText("can do")).toBe(false);
    expect(isBareNoText("no")).toBe(true);
  });
});
