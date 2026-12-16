import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand blot off suggestions", () => {
  test("blot off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blot off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blot off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("blot off without a category opens nothing", () => {
    expect(participationCommand("blot off my photos")).toBeUndefined();
    expect(participationCommand("blot off sam")).toBeUndefined();
  });
});
