import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand fence off suggestions", () => {
  test("fence off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fence off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fence off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("fence off without a category opens nothing", () => {
    expect(participationCommand("fence off my photos")).toBeUndefined();
    expect(participationCommand("fence off sam")).toBeUndefined();
  });
});
