import { describe, expect as vitestExpect, it } from "vitest";
import { expect } from "./gate.ts";

describe("sim gate expect toMatch", () => {
  it("a global regex matches the same text on every assertion", () => {
    const pattern = /abc/g;
    for (let i = 0; i < 3; i++) vitestExpect(() => expect("abc").toMatch(pattern)).not.toThrow();
    vitestExpect(() => expect("xyz").not.toMatch(pattern)).not.toThrow();
  });
});
