import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand stretch suggestions", () => {
  test("stretch reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("stretch dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("stretch work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("stretch without a category opens nothing", () => {
    expect(participationCommand("stretch my photos")).toBeUndefined();
    expect(participationCommand("stretch sam")).toBeUndefined();
  });
});
