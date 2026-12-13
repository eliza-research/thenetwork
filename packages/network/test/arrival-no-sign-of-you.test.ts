import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("arrival no sign of you", () => {
  test("no sign of you/anyone is cannot_find", () => {
    expect(parseArrivalText("No sign of you")?.state).toBe("cannot_find");
    expect(parseArrivalText("No sign of anyone")?.state).toBe("cannot_find");
    expect(parseArrivalText("Can't find you")?.state).toBe("cannot_find");
  });
});
