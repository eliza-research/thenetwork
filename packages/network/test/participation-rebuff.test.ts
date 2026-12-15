import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand rebuff suggestions", () => {
  test("rebuff reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("rebuff dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("rebuff work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("rebuff without a category opens nothing", () => {
    expect(participationCommand("rebuff my photos")).toBeUndefined();
    expect(participationCommand("rebuff sam")).toBeUndefined();
  });
});
