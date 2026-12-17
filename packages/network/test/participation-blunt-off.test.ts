import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand blunt off suggestions", () => {
  test("blunt off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blunt off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blunt off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("blunt off without a category opens nothing", () => {
    expect(participationCommand("blunt off my photos")).toBeUndefined();
    expect(participationCommand("blunt off sam")).toBeUndefined();
  });
});
