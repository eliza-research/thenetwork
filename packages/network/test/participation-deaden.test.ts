import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand deaden suggestions", () => {
  test("deaden reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("deaden dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("deaden work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("deaden without a category opens nothing", () => {
    expect(participationCommand("deaden my photos")).toBeUndefined();
    expect(participationCommand("deaden sam")).toBeUndefined();
  });
});
