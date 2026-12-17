import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand bind off suggestions", () => {
  test("bind off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("bind off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("bind off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("bind off without a category opens nothing", () => {
    expect(participationCommand("bind off my photos")).toBeUndefined();
    expect(participationCommand("bind off sam")).toBeUndefined();
  });
});
