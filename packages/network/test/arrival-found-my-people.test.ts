import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-found-my-people", () => {
  test("arrival-found-my-people", () => {
    expect(parseArrivalText("Found my people")?.state).toBe("met");
    expect(parseArrivalText("Found the group")?.state).toBe("met");
  });
});
