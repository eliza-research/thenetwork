import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand bless suggestions", () => {
  test("bless reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bless dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bless work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("bless without a category opens nothing", () => {
    expect(participationCommand("bless my photos")).toBeUndefined();
    expect(participationCommand("bless sam")).toBeUndefined();
  });
});
