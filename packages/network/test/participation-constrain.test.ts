import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand constrain suggestions", () => {
  test("constrain reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("constrain dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("constrain work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("constrain without a category opens nothing", () => {
    expect(participationCommand("constrain my photos")).toBeUndefined();
    expect(participationCommand("constrain sam")).toBeUndefined();
  });
});
