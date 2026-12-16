import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand clamp off suggestions", () => {
  test("clamp off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("clamp off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("clamp off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("clamp off without a category opens nothing", () => {
    expect(participationCommand("clamp off my photos")).toBeUndefined();
    expect(participationCommand("clamp off sam")).toBeUndefined();
  });
});
