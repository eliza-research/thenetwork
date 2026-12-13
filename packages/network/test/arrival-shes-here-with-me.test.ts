import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-shes-here-with-me", () => {
  test("arrival-shes-here-with-me", () => {
    expect(parseArrivalText("She's here with me")?.state).toBe("met");
    expect(parseArrivalText("I'm with her")?.state).toBe("met");
  });
});
