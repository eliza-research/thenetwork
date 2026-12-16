import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand eclipse off suggestions", () => {
  test("eclipse off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("eclipse off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("eclipse off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("eclipse off without a category opens nothing", () => {
    expect(participationCommand("eclipse off my photos")).toBeUndefined();
    expect(participationCommand("eclipse off sam")).toBeUndefined();
  });
});
