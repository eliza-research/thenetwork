import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand block off suggestions", () => {
  test("block off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("block off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("block off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("block off without a category opens nothing", () => {
    expect(participationCommand("block off my photos")).toBeUndefined();
    expect(participationCommand("block off sam")).toBeUndefined();
  });
});
