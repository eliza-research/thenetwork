import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";
describe("parseArrivalText checked in", () => {
  test("checked in reads as arrived", () => {
    expect(parseArrivalText("just checked in")?.state).toBe("arrived");
    expect(parseArrivalText("checked in at the front")?.state).toBe("arrived");
    expect(parseArrivalText("checked in with him")?.state).not.toBe("arrived");
  });
});
