import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand drawn to suggestions", () => {
  test("drawn to reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("drawn to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("drawn to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("drawn to without a category opens nothing", () => {
    expect(participationCommand("drawn to my photos")).toBeUndefined();
    expect(participationCommand("drawn to sam")).toBeUndefined();
  });
});
