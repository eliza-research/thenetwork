import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand stave off suggestions", () => {
  test("stave off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("stave off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("stave off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("stave off without a category opens nothing", () => {
    expect(participationCommand("stave off my photos")).toBeUndefined();
    expect(participationCommand("stave off sam")).toBeUndefined();
  });
});
