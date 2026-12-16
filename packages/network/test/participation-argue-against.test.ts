import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand argue against suggestions", () => {
  test("argue against reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("argue against dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("argue against work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("argue against without a category opens nothing", () => {
    expect(participationCommand("argue against my photos")).toBeUndefined();
    expect(participationCommand("argue against sam")).toBeUndefined();
  });
});
