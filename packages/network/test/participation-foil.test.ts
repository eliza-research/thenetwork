import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand foil suggestions", () => {
  test("foil reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("foil dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("foil work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("foil without a category opens nothing", () => {
    expect(participationCommand("foil my photos")).toBeUndefined();
    expect(participationCommand("foil sam")).toBeUndefined();
  });
});
