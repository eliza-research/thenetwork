import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand head off suggestions", () => {
  test("head off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("head off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("head off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("head off without a category opens nothing", () => {
    expect(participationCommand("head off my photos")).toBeUndefined();
    expect(participationCommand("head off sam")).toBeUndefined();
  });
});
