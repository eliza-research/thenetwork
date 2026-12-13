import { describe, expect, test } from "vitest";
import { isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("OOO away from weekday", () => {
  test("away-from-weekday subject and body read as OOO", () => {
    expect(isOutOfOfficeMessage({ subject: "Away from Monday to Friday" })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "Hi, I am away from Monday to Friday and will check email then." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "Sounds great, see you Monday." })).toBe(false);
  });
});
