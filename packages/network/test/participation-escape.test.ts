import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand escape suggestions", () => {
  test("escape reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("escape dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("escape work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("escape without a category opens nothing", () => {
    expect(participationCommand("escape my photos")).toBeUndefined();
    expect(participationCommand("escape sam")).toBeUndefined();
  });
});
