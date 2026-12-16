import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand shrug off suggestions", () => {
  test("shrug off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shrug off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shrug off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("shrug off without a category opens nothing", () => {
    expect(participationCommand("shrug off my photos")).toBeUndefined();
    expect(participationCommand("shrug off sam")).toBeUndefined();
  });
});
