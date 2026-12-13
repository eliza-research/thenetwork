import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-just-landed", () => {
  test("arrival-just-landed", () => {
    expect(parseArrivalText("Just landed")?.state).toBe("arrived");
    expect(parseArrivalText("Just arrived")?.state).toBe("arrived");
  });
});
