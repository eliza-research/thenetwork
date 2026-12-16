import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand protest suggestions", () => {
  test("protest reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("protest dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("protest work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("protest without a category opens nothing", () => {
    expect(participationCommand("protest my photos")).toBeUndefined();
    expect(participationCommand("protest sam")).toBeUndefined();
  });
});
