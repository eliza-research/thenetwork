import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand freeze suggestions", () => {
  test("freeze reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("freeze dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("freeze work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("freeze without a category opens nothing", () => {
    expect(participationCommand("freeze my photos")).toBeUndefined();
    expect(participationCommand("freeze sam")).toBeUndefined();
  });
});
