import { describe, expect, test } from "vitest";
import { travelCancellationCommand } from "../service/travel-presence.ts";

describe("travelCancellationCommand i've cancelled", () => {
  test("the perfect-tense form cancels like the simple past", () => {
    expect(travelCancellationCommand("i cancelled my trip to Miami")).toEqual({ city: "miami" });
    expect(travelCancellationCommand("i've cancelled my trip to Miami")).toEqual({ city: "miami" });
    expect(travelCancellationCommand("i have canceled my Miami trip")).toEqual({ city: "miami" });
    expect(travelCancellationCommand("i’ve cancelled my trip to Chicago")).toEqual({ city: "chicago" });
  });

  test("cancelling something else or someone else's trip is not the command", () => {
    expect(travelCancellationCommand("i've cancelled my flight to Miami")).toBeUndefined();
    expect(travelCancellationCommand("she's cancelled my trip to Miami")).toBeUndefined();
  });
});
