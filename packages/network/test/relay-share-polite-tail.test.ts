import { describe, expect, test } from "vitest";
import { parseRelayRequest } from "../../engine/src/relay.ts";

describe("polite-tailed relay SHARE request", () => {
  test("reads a recipient-bearing share request with a thx, ty, or many-thanks tail", () => {
    for (const [text, kind] of [
      ["share my photos with Boris thx", "photo"],
      ["share my photos with Boris ty", "photo"],
      ["share my photos with Boris many thanks", "photo"],
      ["share my photos with Boris, thx", "photo"],
      ["share my photos with Boris, ty!", "photo"],
      ["share my photos with Boris, many thanks!", "photo"],
      ["send my photos to Boris thx", "photo"],
      ["send my photos to Boris many thanks", "photo"],
      ["share my number with Boris thx", "contact_share"],
      ["share my number with Boris ty", "contact_share"],
      ["send my number to Boris many thanks", "contact_share"],
      ["share my email with Boris ty", "contact_share"],
      ["send Boris my number thx", "contact_share"],
      ["send Boris my number ty", "contact_share"],
      ["send Boris my number many thanks", "contact_share"],
      ["please share my photos with Boris ty", "photo"],
      ["can you share my photos with Boris many thanks", "photo"],
    ] as const) {
      expect(parseRelayRequest(text), text).toEqual({ kind, targetName: "Boris" });
    }
    expect(parseRelayRequest("share my photos with my match ty")).toEqual({ kind: "photo" });
  });

  test("keeps the already-read polite tails reading as before", () => {
    for (const text of [
      "share my photos with Boris",
      "share my photos with Boris please",
      "share my photos with Boris pls",
      "share my photos with Boris thanks",
      "share my photos with Boris thank you",
      "share my photos with Boris. Ty",
      "send Boris my photos ty",
    ]) {
      expect(parseRelayRequest(text), text).toEqual({ kind: "photo", targetName: "Boris" });
    }
  });

  test("keeps quoted, reported, conditional, retracted, and questioned tails unread", () => {
    for (const text of [
      "\"share my photos with Boris ty\"",
      "he said share my photos with Boris ty",
      "share my photos with Boris if he asks ty",
      "share my photos with Boris tomorrow ty",
      "share my photos with Boris ty tomorrow",
      "don't share my photos with Boris ty",
      "share my photos with Boris ty?",
      "share my photos with Boris and Ari ty",
      "share my photos ty",
      "send Boris my number thx if he asks",
      "send Boris my number many thanks if he asks",
      "send Boris my number many times",
    ]) {
      expect(parseRelayRequest(text), text).toEqual({ kind: "none" });
    }
  });
});
