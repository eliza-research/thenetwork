import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand squash suggestions", () => {
  test("squash reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("squash dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("squash work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("squash without a category opens nothing", () => {
    expect(participationCommand("squash my photos")).toBeUndefined();
    expect(participationCommand("squash sam")).toBeUndefined();
  });
});
