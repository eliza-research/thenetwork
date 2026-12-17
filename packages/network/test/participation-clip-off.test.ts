import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand clip off suggestions", () => {
  test("clip off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("clip off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("clip off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("clip off without a category opens nothing", () => {
    expect(participationCommand("clip off my photos")).toBeUndefined();
    expect(participationCommand("clip off sam")).toBeUndefined();
  });
});
