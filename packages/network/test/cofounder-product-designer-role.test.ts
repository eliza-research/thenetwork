import { describe, expect, test } from "vitest";
import { extractCofounderDetails } from "../src/classify.ts";

describe("extractCofounderDetails product designer role", () => {
  test("a product designer is the design role, own and sought", () => {
    expect(extractCofounderDetails("I'm a product designer looking for a technical cofounder")).toEqual({
      role: "design",
      seekingRole: "technical",
    });
    expect(extractCofounderDetails("I'm an engineer looking for a product designer cofounder")).toEqual({
      role: "technical",
      seekingRole: "design",
    });
  });

  test("product management titles stay product", () => {
    expect(extractCofounderDetails("I'm a product manager looking for a designer cofounder")).toEqual({
      role: "product",
      seekingRole: "design",
    });
    expect(extractCofounderDetails("Looking for a product cofounder")).toEqual({
      seekingRole: "product",
    });
  });
});
