import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand silence off suggestions", () => {
  test("silence off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("silence off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("silence off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("silence off without a category opens nothing", () => {
    expect(participationCommand("silence off my photos")).toBeUndefined();
    expect(participationCommand("silence off sam")).toBeUndefined();
  });
});
