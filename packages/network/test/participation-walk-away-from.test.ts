import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand walk away from suggestions", () => {
  test("walk away from reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("walk away from dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("walk away from work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("walk away from without a category opens nothing", () => {
    expect(participationCommand("walk away from my photos")).toBeUndefined();
    expect(participationCommand("walk away from sam")).toBeUndefined();
  });
});
