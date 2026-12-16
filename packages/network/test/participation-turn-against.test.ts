import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand turn against suggestions", () => {
  test("turn against reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("turn against dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("turn against work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("turn against without a category opens nothing", () => {
    expect(participationCommand("turn against my photos")).toBeUndefined();
    expect(participationCommand("turn against sam")).toBeUndefined();
  });
});
