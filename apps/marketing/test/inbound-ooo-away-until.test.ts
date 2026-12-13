import { describe, expect, test } from "vitest";
import { isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("OOO away until", () => {
  test("away-until subject and body read as OOO", () => {
    expect(isOutOfOfficeMessage({ subject: "Away until Monday" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "Hi, I am away until Monday and will check email then." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "Away until 5 January, replies after that." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "Sounds great, see you Monday." })).toBe(false);
  });
});
