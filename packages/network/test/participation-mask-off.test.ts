import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand mask off suggestions", () => {
  test("mask off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("mask off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("mask off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("mask off without a category opens nothing", () => {
    expect(participationCommand("mask off my photos")).toBeUndefined();
    expect(participationCommand("mask off sam")).toBeUndefined();
  });
});
