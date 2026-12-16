import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand turn away from suggestions", () => {
  test("turn away from reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("turn away from dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("turn away from work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("turn away from without a category opens nothing", () => {
    expect(participationCommand("turn away from my photos")).toBeUndefined();
    expect(participationCommand("turn away from sam")).toBeUndefined();
  });
});
