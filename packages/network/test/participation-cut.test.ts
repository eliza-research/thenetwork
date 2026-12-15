import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand cut suggestions", () => {
  test("cut reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cut dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cut work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("cut without a category opens nothing", () => {
    expect(participationCommand("cut my photos")).toBeUndefined();
    expect(participationCommand("cut sam")).toBeUndefined();
  });
});
