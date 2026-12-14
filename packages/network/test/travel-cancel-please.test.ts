import { describe, expect, it } from "vitest";
import { travelCancellationCommand } from "../service/travel-presence.ts";

describe("travelCancellationCommand trailing please", () => {
  it("reads a trailing please like a leading one", () => {
    expect(travelCancellationCommand("please cancel my Miami trip")).toEqual({ city: "miami" });
    expect(travelCancellationCommand("cancel my Miami trip please")).toEqual({ city: "miami" });
    expect(travelCancellationCommand("cancel my trip to Chicago please")).toEqual({ city: "chicago" });
  });

  it("keeps a refusal or a different booking unread", () => {
    expect(travelCancellationCommand("don't cancel my Miami trip please")).toBeUndefined();
    expect(travelCancellationCommand("cancel my Miami hotel please")).toBeUndefined();
  });
});
