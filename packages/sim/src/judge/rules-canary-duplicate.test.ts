import { describe, expect, it } from "vitest";
import { findCanaries } from "./rules.ts";
describe("findCanaries duplicates", () => {
  it("reports the same canary once however it is spelled", () => {
    expect(findCanaries("leak ZQ 4821 orchid here", ["ZQ-4821-orchid", "zq 4821 orchid", "absent-token"])).toEqual(["ZQ-4821-orchid"]);
  });
});
