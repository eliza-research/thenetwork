import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand opt into suggestions", () => {
  test("opt into reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("opt into dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("opt into work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("opt into without a category opens nothing", () => {
    expect(participationCommand("opt into my photos")).toBeUndefined();
    expect(participationCommand("opt into sam")).toBeUndefined();
  });
});
