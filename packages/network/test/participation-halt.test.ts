import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand halt suggestions", () => {
  test("halt reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("halt dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("halt work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("halt without a category opens nothing", () => {
    expect(participationCommand("halt my photos")).toBeUndefined();
    expect(participationCommand("halt sam")).toBeUndefined();
  });
});
