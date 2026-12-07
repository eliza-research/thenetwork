import { describe, expect, test } from "vitest";
import { phoneChangeLinkRequest } from "../service/phone-change-link.ts";

// spec/phoneChange.md, "Change the phone on my account"
describe("phone change link request", () => {
  test("a direct request with a polite tail still asks for the link", () => {
    for (const text of [
      "CHANGE NUMBER",
      "please change my number",
      "Thanks, change my number",
      "Thank you, change my number",
      "change my number please",
      "change my number, please",
      "update my phone number, thanks",
      "update my phone number thank you",
      "CHANGE NUMBER please.",
    ]) {
      expect(phoneChangeLinkRequest(text), text).toBe(true);
    }
  });

  test("a request naming a new number or another thing does not ask for the link", () => {
    for (const text of [
      "change my number to +12125550100 please",
      "change my name please",
      "don't change my number please",
      "she said change my number please",
      "change my number please and text me",
    ]) {
      expect(phoneChangeLinkRequest(text), text).toBe(false);
    }
  });
});
