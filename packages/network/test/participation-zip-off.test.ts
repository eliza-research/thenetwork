import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand zip off suggestions", () => {
  test("zip off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("zip off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("zip off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("zip off without a category opens nothing", () => {
    expect(participationCommand("zip off my photos")).toBeUndefined();
    expect(participationCommand("zip off sam")).toBeUndefined();
  });
});
