import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand taper off suggestions", () => {
  test("taper off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("taper off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("taper off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("taper off without a category opens nothing", () => {
    expect(participationCommand("taper off my photos")).toBeUndefined();
    expect(participationCommand("taper off sam")).toBeUndefined();
  });
});
