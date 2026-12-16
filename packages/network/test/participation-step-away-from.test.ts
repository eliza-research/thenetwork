import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand step away from suggestions", () => {
  test("step away from reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("step away from dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("step away from work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("step away from without a category opens nothing", () => {
    expect(participationCommand("step away from my photos")).toBeUndefined();
    expect(participationCommand("step away from sam")).toBeUndefined();
  });
});
