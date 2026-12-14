import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival-everyone-is-here", () => {
  test("arrival-everyone-is-here", () => {
    expect(parseArrivalText("Everyone is here now")?.state).toBe("met");
    expect(parseArrivalText("Found the group")?.state).toBe("met");
  });
});
