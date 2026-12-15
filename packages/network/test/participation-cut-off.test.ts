import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand cut off suggestions", () => {
  test("cut off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cut off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cut off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("cut off without a category opens nothing", () => {
    expect(participationCommand("cut off my photos")).toBeUndefined();
    expect(participationCommand("cut off sam")).toBeUndefined();
  });
});
