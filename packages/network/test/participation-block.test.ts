import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand block suggestions", () => {
  test("block turns a category off like mute", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("block dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("block work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("blocking a person is not a category setting", () => {
    expect(participationCommand("block sam")).toBeUndefined();
    expect(participationCommand("block my ex")).toBeUndefined();
  });
});
