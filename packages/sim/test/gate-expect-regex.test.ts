import { describe, expect as vitestExpect, test } from "vitest";
import { expect } from "../blocks/gate.ts";

describe("sim gate expect", () => {
  test("a global regex reused across gates matches the same text every time", () => {
    const pattern = /ok/g;
    expect("ok").toMatch(pattern);
    expect("ok").toMatch(pattern);
    expect("nope").not.toMatch(pattern);
    expect("nope").not.toMatch(pattern);
    vitestExpect(pattern.lastIndex).toBe(0);
  });
});
