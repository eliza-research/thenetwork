import { describe, expect, test } from "vitest";
import { QA_RUNNERS } from "../runners.ts";

describe("QA runners", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(QA_RUNNERS)).toBe(true);
  });
});
