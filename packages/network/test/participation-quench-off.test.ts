import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand quench off suggestions", () => {
  test("quench off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("quench off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("quench off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("quench off without a category opens nothing", () => {
    expect(participationCommand("quench off my photos")).toBeUndefined();
    expect(participationCommand("quench off sam")).toBeUndefined();
  });
});
