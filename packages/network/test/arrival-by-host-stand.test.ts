import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival by host stand", () => {
  test("i'm by the host stand/entrance is arrived", () => {
    expect(parseArrivalText("I'm by the host stand")?.state).toBe("arrived");
    expect(parseArrivalText("I'm by the entrance")?.state).toBe("arrived");
    expect(parseArrivalText("I'm here")?.state).toBe("arrived");
  });
});
