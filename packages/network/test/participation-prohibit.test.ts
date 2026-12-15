import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand prohibit suggestions", () => {
  test("prohibit reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("prohibit dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("prohibit work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("prohibit without a category opens nothing", () => {
    expect(participationCommand("prohibit my photos")).toBeUndefined();
    expect(participationCommand("prohibit sam")).toBeUndefined();
  });
});
