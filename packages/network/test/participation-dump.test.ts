import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand dump suggestions", () => {
  test("dump reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dump dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dump work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("dump without a category opens nothing", () => {
    expect(participationCommand("dump my photos")).toBeUndefined();
    expect(participationCommand("dump sam")).toBeUndefined();
  });
});
