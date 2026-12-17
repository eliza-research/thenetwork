import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand flick off suggestions", () => {
  test("flick off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("flick off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("flick off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("flick off without a category opens nothing", () => {
    expect(participationCommand("flick off my photos")).toBeUndefined();
    expect(participationCommand("flick off sam")).toBeUndefined();
  });
});
