import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand stitch off suggestions", () => {
  test("stitch off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("stitch off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("stitch off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("stitch off without a category opens nothing", () => {
    expect(participationCommand("stitch off my photos")).toBeUndefined();
    expect(participationCommand("stitch off sam")).toBeUndefined();
  });
});
