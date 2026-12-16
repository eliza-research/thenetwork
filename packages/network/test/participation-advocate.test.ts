import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand advocate suggestions", () => {
  test("advocate reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("advocate dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("advocate work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("advocate without a category opens nothing", () => {
    expect(participationCommand("advocate my photos")).toBeUndefined();
    expect(participationCommand("advocate sam")).toBeUndefined();
  });
});
