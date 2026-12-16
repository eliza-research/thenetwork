import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand take suggestions", () => {
  test("take reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("take dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("take work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("take without a category opens nothing", () => {
    expect(participationCommand("take my photos")).toBeUndefined();
    expect(participationCommand("take sam")).toBeUndefined();
  });
});
