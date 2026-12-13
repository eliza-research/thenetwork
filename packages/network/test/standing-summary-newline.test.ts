import { describe, expect, test } from "vitest";
import { STANDING_COPY } from "../src/standing-intents.ts";

describe("standing copy summary whitespace", () => {
  test("a multi-line summary prints as one list line", () => {
    const line = STANDING_COPY.listLine(
      { ref: "INT-ABCD", number: 1, kind: "want", summary: "meet\n  people", status: "active", inProgress: false, endsAt: null },
      false,
    );
    expect(line).toBe("1. meet people · active · INT-ABCD");
    expect(STANDING_COPY.closed(["meet\npeople"])).toContain("“meet people”");
    expect(STANDING_COPY.closed(["meet people"])).toContain("“meet people”");
  });
});
