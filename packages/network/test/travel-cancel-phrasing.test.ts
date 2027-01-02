import { describe, expect, it } from "vitest";
import { travelCancellationCommand } from "../service/travel-presence.ts";

describe("travelCancellationCommand phrasing", () => {
  it("reads got cancelled", () => {
    expect(travelCancellationCommand("My trip to NYC got cancelled.")).toEqual({ city: "nyc" });
    expect(travelCancellationCommand("my Chicago trip got canceled")).toEqual({ city: "chicago" });
  });

  it("reads I've cancelled and I have canceled", () => {
    expect(travelCancellationCommand("I've cancelled my trip to Miami")).toEqual({ city: "miami" });
    expect(travelCancellationCommand("I’ve canceled my SF trip")).toEqual({ city: "sf" });
    expect(travelCancellationCommand("I have cancelled my trip to LA!")).toEqual({ city: "la" });
  });

  it("keeps the phrasings that already worked", () => {
    expect(travelCancellationCommand("my trip to Chicago is cancelled")).toEqual({ city: "chicago" });
    expect(travelCancellationCommand("I canceled my NYC trip")).toEqual({ city: "nyc" });
    expect(travelCancellationCommand("Please cancel my trip to Miami")).toEqual({ city: "miami" });
  });

  it("does not read other texts as a cancellation", () => {
    expect(travelCancellationCommand("My trip to NYC got moved")).toBeUndefined();
    expect(travelCancellationCommand("I've cancelled my dinner in NYC")).toBeUndefined();
    expect(travelCancellationCommand("my trip to Paris got cancelled")).toBeUndefined();
    expect(travelCancellationCommand("Did my trip to NYC get cancelled?")).toBeUndefined();
  });
});
