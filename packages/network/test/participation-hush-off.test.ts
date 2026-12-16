import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hush off suggestions", () => {
  test("hush off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hush off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hush off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("hush off without a category opens nothing", () => {
    expect(participationCommand("hush off my photos")).toBeUndefined();
    expect(participationCommand("hush off sam")).toBeUndefined();
  });
});
