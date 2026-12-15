import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand exile suggestions", () => {
  test("exile reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("exile dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("exile work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("exile without a category opens nothing", () => {
    expect(participationCommand("exile my photos")).toBeUndefined();
    expect(participationCommand("exile sam")).toBeUndefined();
  });
});
