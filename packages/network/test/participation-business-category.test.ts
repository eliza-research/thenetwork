import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand business category", () => {
  test("business suggestions are the work category, like work suggestions", () => {
    expect(participationCommand("turn off work suggestions")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("turn off business suggestions")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("enable business suggestions")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("no more business matches")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("an unknown category is still not a command", () => {
    expect(participationCommand("turn off astrology suggestions")).toBeUndefined();
    expect(participationCommand("turn off business trips")).toBeUndefined();
  });
});
