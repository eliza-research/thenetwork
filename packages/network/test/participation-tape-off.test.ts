import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand tape off suggestions", () => {
  test("tape off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("tape off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("tape off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("tape off without a category opens nothing", () => {
    expect(participationCommand("tape off my photos")).toBeUndefined();
    expect(participationCommand("tape off sam")).toBeUndefined();
  });
});
