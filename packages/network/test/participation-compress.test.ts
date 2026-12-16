import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand compress suggestions", () => {
  test("compress reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("compress dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("compress work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("compress without a category opens nothing", () => {
    expect(participationCommand("compress my photos")).toBeUndefined();
    expect(participationCommand("compress sam")).toBeUndefined();
  });
});
