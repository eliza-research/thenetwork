import { describe, expect, test } from "vitest";
import { parseRelayRequest } from "../../engine/src/relay.ts";

describe("signed relay SHARE request", () => {
  test("reads a recipient-bearing share request that ends with a signature", () => {
    for (const [text, kind] of [
      ["share my photos with Boris - Sam", "photo"],
      ["share my photos with Boris — Sam", "photo"],
      ["share my photos with Boris – Sam Lee", "photo"],
      ["share my photos with Boris - Sam.", "photo"],
      ["share my photos with Boris - Sam!", "photo"],
      ["send my photos to Boris - Sam", "photo"],
      ["share my number with Boris - Sam", "contact_share"],
      ["send my number to Boris - Sam Lee", "contact_share"],
      ["share my email with Boris - Sam", "contact_share"],
      ["please share my photos with Boris - Sam", "photo"],
      ["can you share my photos with Boris - Sam", "photo"],
      ["share my photos with my match - Sam", "photo"],
      ["share my photos with Boris - René", "photo"],
      ["share my photos with Boris - Élodie", "photo"],
      ["share my photos with Boris - Anne-Marie", "photo"],
      ["share my photos with Boris - O'Brien", "photo"],
      ["share my photos with Boris - O’Brien", "photo"],
    ] as const) {
      expect(parseRelayRequest(text), text).toEqual({ kind, targetName: text.includes("my match") ? undefined : "Boris" });
    }
  });

  test("keeps the bare and leading-recipient forms reading as before", () => {
    expect(parseRelayRequest("share my photos with Boris")).toEqual({ kind: "photo", targetName: "Boris" });
    expect(parseRelayRequest("send Boris my photos - Sam")).toEqual({ kind: "photo", targetName: "Boris" });
    expect(parseRelayRequest("send Ari my number - Sam")).toEqual({ kind: "contact_share", targetName: "Ari" });
  });

  test("keeps quoted, reported, conditional, retracted, and unsigned tails unread", () => {
    for (const text of [
      "share my photos with Boris - sam",
      "share my photos with Boris - Sam Lee Park",
      "share my photos with Boris - Sam and Ari",
      "share my photos with Boris and Ari - Sam",
      "share my photos - Sam",
      "\"share my photos with Boris - Sam\"",
      "he said share my photos with Boris - Sam",
      "share my photos with Boris if he asks - Sam",
      "share my photos with Boris - If Necessary",
      "share my photos with Boris - Unless Necessary",
      "share my photos with Boris tomorrow - Sam",
      "share my photos with Boris - Tomorrow",
      "share my photos with Boris - Wait",
      "share my photos with Boris - No",
      "share my photos with Boris - Never Mind",
      "share my photos with Boris - Thanks",
      "don't share my photos with Boris - Sam",
      "share my photos with Boris - Sam?",
      "share my photos with Boris - rené",
      "share my photos with Boris - René?",
    ]) {
      expect(parseRelayRequest(text), text).toEqual({ kind: "none" });
    }
  });
});
