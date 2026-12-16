import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand laugh off suggestions", () => {
  test("laugh off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("laugh off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("laugh off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("laugh off without a category opens nothing", () => {
    expect(participationCommand("laugh off my photos")).toBeUndefined();
    expect(participationCommand("laugh off sam")).toBeUndefined();
  });
});
