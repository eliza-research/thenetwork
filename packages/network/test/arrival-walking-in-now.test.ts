import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival walking in now", () => {
  test("arrival walking in now", () => {
    expect(parseArrivalText("Walking in now")?.state).toBe("arrived");
    expect(parseArrivalText("I'm here")?.state).toBe("arrived");
  });
});
