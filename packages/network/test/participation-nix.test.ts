import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand nix suggestions", () => {
  test("nix reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("nix dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("nix work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("nix without a category opens nothing", () => {
    expect(participationCommand("nix my photos")).toBeUndefined();
    expect(participationCommand("nix sam")).toBeUndefined();
  });
});
