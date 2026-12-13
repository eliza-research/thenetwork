import { describe, expect, test } from "vitest";
import { ancestorsOf, descendantsOf } from "../src/tags/index.ts";
describe("tag relations id normalisation", () => {
  test("padded and capitalised tag ids read the same relations", () => {
    expect(ancestorsOf(" Interest:Bouldering ")).toEqual(ancestorsOf("interest:bouldering"));
    expect(ancestorsOf("interest:bouldering").length).toBeGreaterThan(0);
    expect(descendantsOf(" INTEREST:BOULDERING ")).toEqual(descendantsOf("interest:bouldering"));
    expect(ancestorsOf("interest:not_a_tag")).toEqual([]);
  });
});
