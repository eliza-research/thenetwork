import { describe, expect, test } from "vitest";
import { parseRelayRequest } from "../../engine/src/relay.ts";

describe("thanks-headed SHARE requests", () => {
  test.each([
    ["thanks, share my photos with Boris", "photo", "Boris"],
    ["thanks share my photos with Boris", "photo", "Boris"],
    ["thank you, share my photos with Boris", "photo", "Boris"],
    ["thank you share my photos with Boris", "photo", "Boris"],
    ["thanks, share this photo with Boris", "photo", "Boris"],
    ["thanks, share Boris my photos", "photo", "Boris"],
    ["thanks, share my photo with Boris", "photo", "Boris"],
    ["thanks, share my pics with Boris", "photo", "Boris"],
    ["Thanks, share my photos with Boris.", "photo", "Boris"],
    ["thanks, send Boris my photos", "photo", "Boris"],
    ["thx, share my photos with Boris", "photo", "Boris"],
    ["thanks! share my photos with Boris", "photo", "Boris"],
    ["thanks, share my number with Boris", "contact_share", "Boris"],
    ["thank you, send Ari my number", "contact_share", "Ari"],
  ] as const)("a thanks head keeps a direct share a share request: %s", (text, kind, targetName) => {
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
    "thanks, she said share my photos with Boris",
    "thanks, share my photos with Boris tomorrow",
    "\"thanks, share my photos with Boris\"",
    "thanks, don't share my photos with Boris",
    "thanks, I don't want to share my photos with Boris",
    "thanks, share my photos",
    "thanks, share this photo",
    "sorry, share my photos with Boris",
    "oops, share my photos with Boris",
  ])("a non-direct or other-headed thanks share stays unread: %s", (text) => {
    expect(parseRelayRequest(text).kind).toBe("none");
  });
});
