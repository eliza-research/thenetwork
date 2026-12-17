import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand obsessed with suggestions", () => {
  test("obsessed with reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("obsessed with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("obsessed with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("obsessed with without a category opens nothing", () => {
    expect(participationCommand("obsessed with my photos")).toBeUndefined();
    expect(participationCommand("obsessed with sam")).toBeUndefined();
  });
});
