import { describe, expect, test } from "vitest";
import { brandOf } from "../src/copy.ts";

describe("net-copy-brandof-blank-the", () => {
  test("net-copy-brandof-blank-the", () => {
    expect(brandOf({ name: "  THE Network ", brand: { agentName: "  " } })).toEqual({ agent: "the Network's agent", name: "the Network" });
    expect(brandOf({ name: "The Network", brand: { agentName: "the Network's agent" } }).name).toBe("the Network");
  });
});
