import { describe, expect, test } from "vitest";
import { phoneChangeLinkRequest } from "../service/phone-change-link.ts";

// spec/phoneChange.md, "Change the phone on my account"
describe("phone change link request with an extended polite head or tail", () => {
  const cores = ["change my number", "change my phone number", "update my number", "update my phone number"];
  const heads = ["thanks, ", "thank you, ", "thanks ", "please, ", "pls ", "thx, ", "thank you so much, ", "thanks so much ", "thank you very much, ", "thanks a lot, "];
  const tails = [", thx", ", thanks so much", " thank you very much", ", thanks a lot", " pls"];

  test("a direct request with any polite head still asks for the link", () => {
    for (const core of cores) {
      expect(phoneChangeLinkRequest(core), core).toBe(true);
      expect(phoneChangeLinkRequest(`please ${core}`), core).toBe(true);
      for (const head of heads) {
        expect(phoneChangeLinkRequest(`${head}${core}`), head + core).toBe(true);
      }
      expect(phoneChangeLinkRequest(`${core}.`), core).toBe(true);
      expect(phoneChangeLinkRequest(`${core} please.`), core).toBe(true);
    }
  });

  test("a direct request with an extended polite tail still asks for the link", () => {
    for (const core of cores) {
      for (const tail of tails) {
        expect(phoneChangeLinkRequest(`${core}${tail}`), core + tail).toBe(true);
        expect(phoneChangeLinkRequest(`${core}${tail}.`), core + tail).toBe(true);
      }
    }
  });

  test("a ty-headed request and a thanks-headed request with a sentence mark still ask for the link", () => {
    for (const core of cores) {
      for (const head of ["ty, ", "thanks! ", "thanks. "]) {
        expect(phoneChangeLinkRequest(`${head}${core}`), head + core).toBe(true);
      }
    }
  });

  test("a request naming a new number, another thing, or extra words does not ask for the link", () => {
    for (const text of [
      "thx, change my number to +12125550100",
      "thanks so much, change my name",
      "pls don't change my number",
      "she said thx change my number please",
      "thx, change my number please and text me",
      "thx, change my number tomorrow",
      "thanks a lot, change my number if it works",
      "change my number, thx tomorrow",
      "change my number thanks so much and text me",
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
