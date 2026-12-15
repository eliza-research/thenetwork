import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand prevent suggestions", () => {
  test("prevent reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("prevent dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("prevent work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("prevent without a category opens nothing", () => {
    expect(participationCommand("prevent my photos")).toBeUndefined();
    expect(participationCommand("prevent sam")).toBeUndefined();
  });
});
