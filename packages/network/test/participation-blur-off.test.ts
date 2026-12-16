import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand blur off suggestions", () => {
  test("blur off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blur off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blur off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("blur off without a category opens nothing", () => {
    expect(participationCommand("blur off my photos")).toBeUndefined();
    expect(participationCommand("blur off sam")).toBeUndefined();
  });
});
