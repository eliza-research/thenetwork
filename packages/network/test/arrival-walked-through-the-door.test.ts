import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-walked-through-the-door", () => {
  test("arrival-walked-through-the-door", () => {
    expect(parseArrivalText("Just walked through the door")?.state).toBe("arrived");
    expect(parseArrivalText("Just walked in")?.state).toBe("arrived");
  });
});
