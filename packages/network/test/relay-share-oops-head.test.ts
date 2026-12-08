import { describe, expect, test } from "vitest";
import { parseRelayRequest } from "../../engine/src/relay.ts";

describe("oops-headed SHARE requests", () => {
  test.each([
    ["oops, share my photos with Boris", "photo", "Boris"],
    ["oops share my photos with Boris", "photo", "Boris"],
    ["oops, share this photo with Boris", "photo", "Boris"],
    ["oops, share Boris my photos", "photo", "Boris"],
    ["oops, share my photo with Boris", "photo", "Boris"],
    ["oops, share my pics with Boris", "photo", "Boris"],
    ["Oops, share my photos with Boris.", "photo", "Boris"],
    ["oops, send Boris my photos", "photo", "Boris"],
    ["oops! share my photos with Boris", "photo", "Boris"],
    ["oops, share my number with Boris", "contact_share", "Boris"],
    ["oops, send Ari my number", "contact_share", "Ari"],
  ] as const)("an oops head keeps a direct share a share request: %s", (text, kind, targetName) => {
    expect(parseRelayRequest(text)).toMatchObject({ kind, targetName });
  });

  test.each([
    ["share my photos with Boris", "photo", "Boris"],
    ["share Boris my photos", "photo", "Boris"],
    ["share this photo with Boris", "photo", "Boris"],
    ["send Boris my photos", "photo", "Boris"],
    ["share my number with Boris", "contact_share", "Boris"],
    ["send Ari my number", "contact_share", "Ari"],
  ] as const)("the bare share already reads: %s", (text, kind, targetName) => {
    expect(parseRelayRequest(text)).toMatchObject({ kind, targetName });
  });

  test.each([
    "oops, she said share my photos with Boris",
    "oops, share my photos with Boris tomorrow",
    "\"oops, share my photos with Boris\"",
    "oops, don't share my photos with Boris",
    "oops, I don't want to share my photos with Boris",
    "oops, share my photos",
    "oops, share this photo",
    "sorry, share my photos with Boris",
    "thanks, share my photos with Boris",
  ])("a non-direct or other-headed oops share stays unread: %s", (text) => {
    expect(parseRelayRequest(text).kind).toBe("none");
  });
});
