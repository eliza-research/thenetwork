import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-at-the-front-door", () => {
  test("arrival-at-the-front-door", () => {
    expect(parseArrivalText("At the front door")?.state).toBe("arrived");
    expect(parseArrivalText("At the door")?.state).toBe("arrived");
  });
});
