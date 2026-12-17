import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand nuts about suggestions", () => {
  test("nuts about reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("nuts about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("nuts about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("nuts about without a category opens nothing", () => {
    expect(participationCommand("nuts about my photos")).toBeUndefined();
    expect(participationCommand("nuts about sam")).toBeUndefined();
  });
});
