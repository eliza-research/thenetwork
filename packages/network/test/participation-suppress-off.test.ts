import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand suppress off suggestions", () => {
  test("suppress off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("suppress off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("suppress off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("suppress off without a category opens nothing", () => {
    expect(participationCommand("suppress off my photos")).toBeUndefined();
    expect(participationCommand("suppress off sam")).toBeUndefined();
  });
});
