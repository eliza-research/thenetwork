import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-just-came-inside", () => {
  test("arrival-just-came-inside", () => {
    expect(parseArrivalText("Just came inside")?.state).toBe("arrived");
    expect(parseArrivalText("Here now")?.state).toBe("arrived");
  });
});
