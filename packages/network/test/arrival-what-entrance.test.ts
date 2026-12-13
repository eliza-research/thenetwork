import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-what-entrance", () => {
  test("arrival-what-entrance", () => {
    expect(parseArrivalText("What entrance are you at?")?.state).toBe("cannot_find");
    expect(parseArrivalText("Which entrance?")?.state).toBe("cannot_find");
  });
});
