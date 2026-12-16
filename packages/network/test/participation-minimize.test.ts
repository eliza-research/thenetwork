import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand minimize suggestions", () => {
  test("minimize reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("minimize dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("minimize work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("minimize without a category opens nothing", () => {
    expect(participationCommand("minimize my photos")).toBeUndefined();
    expect(participationCommand("minimize sam")).toBeUndefined();
  });
});
