import { describe, expect as vitestExpect, test } from "vitest";
import { expect } from "../blocks/gate.ts";

describe("sim gate expect toThrow", () => {
  test("an async function is not graded as not throwing", () => {
    vitestExpect(() => expect(async () => { throw new Error("boom"); }).not.toThrow()).toThrow(/async/);
    vitestExpect(() => expect(async () => 1).toThrow()).toThrow(/async/);
  });

  test("synchronous functions keep their verdict", () => {
    vitestExpect(() => expect(() => { throw new Error("boom"); }).toThrow()).not.toThrow();
    vitestExpect(() => expect(() => 1).not.toThrow()).not.toThrow();
    vitestExpect(() => expect(() => 1).toThrow()).toThrow();
  });
});
