import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wind down suggestions", () => {
  test("wind down reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wind down dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wind down work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("wind down without a category opens nothing", () => {
    expect(participationCommand("wind down my photos")).toBeUndefined();
    expect(participationCommand("wind down sam")).toBeUndefined();
  });
});
