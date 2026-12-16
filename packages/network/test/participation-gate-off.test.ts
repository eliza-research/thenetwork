import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand gate off suggestions", () => {
  test("gate off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("gate off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("gate off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("gate off without a category opens nothing", () => {
    expect(participationCommand("gate off my photos")).toBeUndefined();
    expect(participationCommand("gate off sam")).toBeUndefined();
  });
});
