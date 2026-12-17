import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand preoccupied with suggestions", () => {
  test("preoccupied with reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("preoccupied with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("preoccupied with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("preoccupied with without a category opens nothing", () => {
    expect(participationCommand("preoccupied with my photos")).toBeUndefined();
    expect(participationCommand("preoccupied with sam")).toBeUndefined();
  });
});
