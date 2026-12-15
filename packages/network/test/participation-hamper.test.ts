import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hamper suggestions", () => {
  test("hamper reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hamper dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hamper work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("hamper without a category opens nothing", () => {
    expect(participationCommand("hamper my photos")).toBeUndefined();
    expect(participationCommand("hamper sam")).toBeUndefined();
  });
});
