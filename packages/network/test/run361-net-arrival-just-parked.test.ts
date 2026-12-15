import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("net-arrival-just-parked", () => {
  test("net-arrival-just-parked", () => {
    expect(parseArrivalText("just parked")?.state).toBe("arrived");
  });
});
