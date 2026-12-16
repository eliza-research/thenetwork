import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand board off suggestions", () => {
  test("board off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("board off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("board off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("board off without a category opens nothing", () => {
    expect(participationCommand("board off my photos")).toBeUndefined();
    expect(participationCommand("board off sam")).toBeUndefined();
  });
});
