import { describe, expect, test } from "vitest";
import { brandOf } from "../src/copy.ts";

describe("net-brand-of-the-normalise", () => {
  test("net-brand-of-the-normalise", () => {
    expect(brandOf({ name: "THE  Network", brand: { agentName: " the Network's agent " } })).toEqual({ agent: "the Network's agent", name: "the Network" });
    expect(brandOf({ name: "The Network", brand: { agentName: "the Network's agent" } }).name).toBe("the Network");
  });
});
