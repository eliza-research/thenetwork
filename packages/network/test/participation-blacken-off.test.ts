import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand blacken off suggestions", () => {
  test("blacken off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blacken off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blacken off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("blacken off without a category opens nothing", () => {
    expect(participationCommand("blacken off my photos")).toBeUndefined();
    expect(participationCommand("blacken off sam")).toBeUndefined();
  });
});
