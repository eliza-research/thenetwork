import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand shake off suggestions", () => {
  test("shake off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shake off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shake off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("shake off without a category opens nothing", () => {
    expect(participationCommand("shake off my photos")).toBeUndefined();
    expect(participationCommand("shake off sam")).toBeUndefined();
  });
});
