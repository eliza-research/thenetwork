import { describe, expect, test } from "vitest";
import { phoneChangeLinkRequest } from "../service/phone-change-link.ts";

describe("phoneChangeLinkRequest typed variants", () => {
  test("a first-person or polite request reads like the bare command", () => {
    for (const text of [
      "change my phone number",
      "please change my phone number",
      "change my phone number please",
      "I need to change my phone number",
      "I want to update my number",
      "I'd like to update my number, thanks",
    ]) {
      expect(phoneChangeLinkRequest(text), text).toBe(true);
    }
  });

  test("a refusal, someone else's number or a stated new number is not the request", () => {
    for (const text of [
      "don't change my number",
      "change his number",
      "I need to change my number to 555-0100",
      "she wants to change her number",
    ]) {
      expect(phoneChangeLinkRequest(text), text).toBe(false);
    }
  });
});
