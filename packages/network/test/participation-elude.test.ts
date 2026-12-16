import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand elude suggestions", () => {
  test("elude reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("elude dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("elude work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("elude without a category opens nothing", () => {
    expect(participationCommand("elude my photos")).toBeUndefined();
    expect(participationCommand("elude sam")).toBeUndefined();
  });
});
