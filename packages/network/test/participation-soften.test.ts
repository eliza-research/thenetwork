import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand soften suggestions", () => {
  test("soften reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("soften dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("soften work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("soften without a category opens nothing", () => {
    expect(participationCommand("soften my photos")).toBeUndefined();
    expect(participationCommand("soften sam")).toBeUndefined();
  });
});
