import { describe, expect, test } from "vitest";
import { travelCancellationCommand } from "../service/travel-presence.ts";

describe("travelCancellationCommand had-to form", () => {
  test("had to cancel reads like cancelled, both word orders", () => {
    expect(travelCancellationCommand("I cancelled my trip to Miami")).toEqual({ city: "miami" });
    expect(travelCancellationCommand("I had to cancel my trip to Miami")).toEqual({ city: "miami" });
    expect(travelCancellationCommand("I had to cancel my Miami trip")).toEqual({ city: "miami" });
  });

  test("another event or another person is not the member's trip cancellation", () => {
    expect(travelCancellationCommand("I had to cancel my meeting in Miami")).toBeUndefined();
    expect(travelCancellationCommand("she had to cancel my trip to Miami")).toBeUndefined();
  });
});
