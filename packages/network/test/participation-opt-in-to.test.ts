import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand opt in to suggestions", () => {
  test("opt in to reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("opt in to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("opt in to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("opt in to without a category opens nothing", () => {
    expect(participationCommand("opt in to my photos")).toBeUndefined();
    expect(participationCommand("opt in to sam")).toBeUndefined();
  });
});
