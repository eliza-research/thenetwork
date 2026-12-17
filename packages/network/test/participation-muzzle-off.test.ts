import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand muzzle off suggestions", () => {
  test("muzzle off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("muzzle off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("muzzle off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("muzzle off without a category opens nothing", () => {
    expect(participationCommand("muzzle off my photos")).toBeUndefined();
    expect(participationCommand("muzzle off sam")).toBeUndefined();
  });
});
