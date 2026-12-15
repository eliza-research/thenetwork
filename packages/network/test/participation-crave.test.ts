import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand crave suggestions", () => {
  test("crave reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crave dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crave work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("crave without a category opens nothing", () => {
    expect(participationCommand("crave my photos")).toBeUndefined();
    expect(participationCommand("crave sam")).toBeUndefined();
  });
});
