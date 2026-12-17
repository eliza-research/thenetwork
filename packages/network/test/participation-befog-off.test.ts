import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand befog off suggestions", () => {
  test("befog off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("befog off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("befog off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("befog off without a category opens nothing", () => {
    expect(participationCommand("befog off my photos")).toBeUndefined();
    expect(participationCommand("befog off sam")).toBeUndefined();
  });
});
