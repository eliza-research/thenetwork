import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand temper suggestions", () => {
  test("temper reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("temper dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("temper work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("temper without a category opens nothing", () => {
    expect(participationCommand("temper my photos")).toBeUndefined();
    expect(participationCommand("temper sam")).toBeUndefined();
  });
});
