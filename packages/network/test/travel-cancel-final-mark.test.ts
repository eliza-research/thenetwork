import { expect, test } from "vitest";
import { travelCancellationCommand } from "../service/travel-presence.ts";

test("a travel cancellation with a spaced final mark still cancels the trip", () => {
  expect(travelCancellationCommand("My trip to Chicago is cancelled .")).toEqual({ city: "chicago" });
  expect(travelCancellationCommand("my NYC trip was canceled !")).toEqual({ city: "nyc" });
  expect(travelCancellationCommand("Cancel my trip to San Francisco  .")).toEqual({ city: "sf" });
  expect(travelCancellationCommand("I cancelled my Miami trip\u00a0!")).toEqual({ city: "miami" });
});

test("the forms that already cancelled a trip read the same", () => {
  expect(travelCancellationCommand("my trip to Chicago is cancelled")).toEqual({ city: "chicago" });
  expect(travelCancellationCommand("My trip to Chicago is cancelled.")).toEqual({ city: "chicago" });
  expect(travelCancellationCommand("Please cancel my LA trip!")).toEqual({ city: "la" });
});

test("text that is not a cancellation is still left alone", () => {
  expect(travelCancellationCommand("My trip to Chicago is cancelled ?")).toBeUndefined();
  expect(travelCancellationCommand("My trip to Chicago is cancelled !!")).toBeUndefined();
  expect(travelCancellationCommand("Was my trip to Chicago cancelled .")).toBeUndefined();
  expect(travelCancellationCommand("my trip to Boston is cancelled .")).toBeUndefined();
  expect(travelCancellationCommand(" .")).toBeUndefined();
});
