import { describe, expect, test } from "vitest";
import { travelCancellationCommand } from "../service/travel-presence.ts";

// spec/travelPresence.md, "A signed travel cancellation removes one saved trip"
describe("travel cancellation with a thanks head", () => {
  test("a direct cancellation after a thanks head still removes the trip", () => {
    for (const text of [
      "cancel my trip to Chicago",
      "please cancel my Chicago trip",
      "thanks, cancel my trip to Chicago",
      "thanks,cancel my trip to Chicago",
      "thx, cancel my trip to Chicago",
      "ty, cancel my trip to Chicago",
      "thank you, cancel my Chicago trip",
      "thanks so much, my trip to Chicago is cancelled",
      "thank you very much, I cancelled my trip to Miami",
    ]) {
      expect(travelCancellationCommand(text), text).toBeDefined();
    }
    expect(travelCancellationCommand("thanks, cancel my trip to Chicago")).toEqual({ city: "chicago" });
  });

  test("a quoted, refused or other person's cancellation stays unread", () => {
    for (const text of [
      "no thanks, cancel my trip to Chicago",
      "she said thanks, cancel my trip to Chicago",
      "thanks, but do not cancel my trip to Chicago",
      "thanks, cancel her trip to Chicago",
      "thanks, should I cancel my trip to Chicago?",
    ]) {
      expect(travelCancellationCommand(text), text).toBeUndefined();
    }
  });
});
