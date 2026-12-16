import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand keep off suggestions", () => {
  test("keep off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("keep off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("keep off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("keep off without a category opens nothing", () => {
    expect(participationCommand("keep off my photos")).toBeUndefined();
    expect(participationCommand("keep off sam")).toBeUndefined();
  });
});
