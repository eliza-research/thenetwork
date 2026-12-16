import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand stifle off suggestions", () => {
  test("stifle off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("stifle off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("stifle off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("stifle off without a category opens nothing", () => {
    expect(participationCommand("stifle off my photos")).toBeUndefined();
    expect(participationCommand("stifle off sam")).toBeUndefined();
  });
});
