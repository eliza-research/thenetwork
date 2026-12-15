import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand ease off suggestions", () => {
  test("ease off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("ease off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("ease off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("ease off without a category opens nothing", () => {
    expect(participationCommand("ease off my photos")).toBeUndefined();
    expect(participationCommand("ease off sam")).toBeUndefined();
  });
});
