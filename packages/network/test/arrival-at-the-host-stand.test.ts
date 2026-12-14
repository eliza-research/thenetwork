import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-at-the-host-stand", () => {
  test("arrival-at-the-host-stand", () => {
    expect(parseArrivalText("At the host stand")?.state).toBe("arrived");
    expect(parseArrivalText("At the entrance")?.state).toBe("arrived");
  });
});
