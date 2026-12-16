import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand shrink suggestions", () => {
  test("shrink reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shrink dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shrink work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("shrink without a category opens nothing", () => {
    expect(participationCommand("shrink my photos")).toBeUndefined();
    expect(participationCommand("shrink sam")).toBeUndefined();
  });
});
