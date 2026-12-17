import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand slice off suggestions", () => {
  test("slice off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("slice off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("slice off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("slice off without a category opens nothing", () => {
    expect(participationCommand("slice off my photos")).toBeUndefined();
    expect(participationCommand("slice off sam")).toBeUndefined();
  });
});
