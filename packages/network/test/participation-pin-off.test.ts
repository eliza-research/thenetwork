import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand pin off suggestions", () => {
  test("pin off reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pin off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pin off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("pin off without a category opens nothing", () => {
    expect(participationCommand("pin off my photos")).toBeUndefined();
    expect(participationCommand("pin off sam")).toBeUndefined();
  });
});
