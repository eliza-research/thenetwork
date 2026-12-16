import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand dim off suggestions", () => {
  test("dim off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dim off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dim off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("dim off without a category opens nothing", () => {
    expect(participationCommand("dim off my photos")).toBeUndefined();
    expect(participationCommand("dim off sam")).toBeUndefined();
  });
});
