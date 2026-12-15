import { describe, expect, test } from "vitest";
import { canonicalInput } from "../src/engine.ts";

describe("eng-canonical-null-entry", () => {
  test("eng-canonical-null-entry", () => {
    const out = canonicalInput({ members: [null, { id: "b" }, { id: "a" }] } as never) as unknown as { members: unknown[] };
    expect(out.members).toEqual([{ id: "a" }, { id: "b" }, null]);
  });
});
