import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-just-parked-outside", () => {
  test("arrival-just-parked-outside", () => {
    expect(parseArrivalText("Just parked outside")?.state).toBe("arrived");
    expect(parseArrivalText("Here now")?.state).toBe("arrived");
  });
});
