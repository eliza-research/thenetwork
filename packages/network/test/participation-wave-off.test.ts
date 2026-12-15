import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wave off suggestions", () => {
  test("wave off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wave off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wave off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("wave off without a category opens nothing", () => {
    expect(participationCommand("wave off my photos")).toBeUndefined();
    expect(participationCommand("wave off sam")).toBeUndefined();
  });
});
