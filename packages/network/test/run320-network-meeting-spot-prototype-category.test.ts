import { describe, expect, test } from "vitest";
import { meetingSpot } from "../src/geo.ts";

describe("network-meeting-spot-prototype-category", () => {
  test("network-meeting-spot-prototype-category", () => {
    expect(() => meetingSpot([], "constructor" as never, ["constructor"])).not.toThrow();
    expect(() => meetingSpot([], "chess", [])).not.toThrow();
  });
});
