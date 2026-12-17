import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wild about suggestions", () => {
  test("wild about reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("wild about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("wild about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("wild about without a category opens nothing", () => {
    expect(participationCommand("wild about my photos")).toBeUndefined();
    expect(participationCommand("wild about sam")).toBeUndefined();
  });
});
