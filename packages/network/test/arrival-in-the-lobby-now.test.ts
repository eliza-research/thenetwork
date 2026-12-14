import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-in-the-lobby-now", () => {
  test("arrival-in-the-lobby-now", () => {
    expect(parseArrivalText("In the lobby now")?.state).toBe("arrived");
    expect(parseArrivalText("Here now")?.state).toBe("arrived");
  });
});
