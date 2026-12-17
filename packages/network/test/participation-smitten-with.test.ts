import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand smitten with suggestions", () => {
  test("smitten with reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("smitten with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("smitten with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("smitten with without a category opens nothing", () => {
    expect(participationCommand("smitten with my photos")).toBeUndefined();
    expect(participationCommand("smitten with sam")).toBeUndefined();
  });
});
