import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand cast off suggestions", () => {
  test("cast off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cast off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cast off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("cast off without a category opens nothing", () => {
    expect(participationCommand("cast off my photos")).toBeUndefined();
    expect(participationCommand("cast off sam")).toBeUndefined();
  });
});
