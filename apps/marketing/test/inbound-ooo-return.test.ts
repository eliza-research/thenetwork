import { describe, expect, test } from "vitest";
import { isOutOfOfficeMessage } from "../src/inbound-classifier.ts";

describe("OOO return phrasing", () => {
  test("annual leave, holiday and return dates read as OOO", () => {
    expect(isOutOfOfficeMessage({ text: "Thanks, I am on annual leave and returning on Monday." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I'm on holiday until Friday, back on Monday." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "Returning on 5 January, limited replies until then." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "I will be back on Monday." })).toBe(true);
    expect(isOutOfOfficeMessage({ text: "Sounds great, back on track with the plan." })).toBe(false);
  });
});
