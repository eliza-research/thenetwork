import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand tie off suggestions", () => {
  test("tie off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("tie off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("tie off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("tie off without a category opens nothing", () => {
    expect(participationCommand("tie off my photos")).toBeUndefined();
    expect(participationCommand("tie off sam")).toBeUndefined();
  });
});
