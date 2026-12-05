import { describe, expect, it } from "vitest";
import { travelCancellationCommand } from "../service/travel-presence.ts";

describe("travelCancellationCommand courtesy tail", () => {
  it("reads a direct cancel request that ends with please", () => {
    expect(travelCancellationCommand("Cancel my trip to Chicago please")).toEqual({ city: "chicago" });
    expect(travelCancellationCommand("cancel my Chicago trip please")).toEqual({ city: "chicago" });
    expect(travelCancellationCommand("Cancel my trip to Chicago, please.")).toEqual({ city: "chicago" });
  });

  it("keeps reading the cancel forms it already reads", () => {
    expect(travelCancellationCommand("please cancel my trip to Chicago")).toEqual({ city: "chicago" });
    expect(travelCancellationCommand("Cancel my trip to Chicago.")).toEqual({ city: "chicago" });
    expect(travelCancellationCommand("my trip to Chicago is cancelled")).toEqual({ city: "chicago" });
    expect(travelCancellationCommand("I cancelled my Chicago trip")).toEqual({ city: "chicago" });
  });

  it("does not read questions or conditional mentions as cancellations", () => {
    expect(travelCancellationCommand("Cancel my trip to Chicago please?")).toBeUndefined();
    expect(travelCancellationCommand("Should I cancel my trip to Chicago please")).toBeUndefined();
    expect(travelCancellationCommand("If I cancel my trip to Chicago please")).toBeUndefined();
  });
});
