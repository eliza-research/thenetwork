import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand refrain from suggestions", () => {
  test("refrain from reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("refrain from dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("refrain from work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("refrain from without a category opens nothing", () => {
    expect(participationCommand("refrain from my photos")).toBeUndefined();
    expect(participationCommand("refrain from sam")).toBeUndefined();
  });
});
