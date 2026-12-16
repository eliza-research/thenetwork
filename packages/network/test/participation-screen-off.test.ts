import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand screen off suggestions", () => {
  test("screen off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("screen off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("screen off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("screen off without a category opens nothing", () => {
    expect(participationCommand("screen off my photos")).toBeUndefined();
    expect(participationCommand("screen off sam")).toBeUndefined();
  });
});
