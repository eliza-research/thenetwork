import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand kill suggestions", () => {
  test("kill reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("kill dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("kill work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("kill without a category opens nothing", () => {
    expect(participationCommand("kill my photos")).toBeUndefined();
    expect(participationCommand("kill sam")).toBeUndefined();
  });
});
