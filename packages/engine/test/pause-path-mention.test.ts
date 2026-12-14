import { describe, expect, test } from "vitest";
import { PAUSE_PATH, withPausePath } from "../src/attention.ts";

describe("withPausePath", () => {
  test("a mention of opting out does not replace the pause path", () => {
    expect(withPausePath("You can opt out of the venue list any time.")).toContain(PAUSE_PATH);
    expect(withPausePath("Sam said reply stop was confusing.")).toContain(PAUSE_PATH);
    expect(withPausePath("Text STOP to opt out of the raffle.")).toContain(PAUSE_PATH);
  });

  test("a body that already carries the pause path is unchanged", () => {
    const body = `Two things for this week.\n${PAUSE_PATH}`;
    expect(withPausePath(body)).toBe(body);
    expect(withPausePath("Hello there.")).toBe(`Hello there. ${PAUSE_PATH}`);
  });
});
