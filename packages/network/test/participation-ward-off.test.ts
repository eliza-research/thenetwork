import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand ward off suggestions", () => {
  test("ward off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("ward off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("ward off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("ward off without a category opens nothing", () => {
    expect(participationCommand("ward off my photos")).toBeUndefined();
    expect(participationCommand("ward off sam")).toBeUndefined();
  });
});
