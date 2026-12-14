import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-where-is-everyone", () => {
  test("arrival-where-is-everyone", () => {
    expect(parseArrivalText("Where is everyone")?.state).toBe("cannot_find");
    expect(parseArrivalText("Where are you?")?.state).toBe("cannot_find");
  });
});
