import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand passionate about suggestions", () => {
  test("passionate about reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("passionate about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("passionate about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("passionate about without a category opens nothing", () => {
    expect(participationCommand("passionate about my photos")).toBeUndefined();
    expect(participationCommand("passionate about sam")).toBeUndefined();
  });
});
