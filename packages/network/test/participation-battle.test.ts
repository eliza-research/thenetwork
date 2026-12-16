import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand battle suggestions", () => {
  test("battle reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("battle dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("battle work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("battle without a category opens nothing", () => {
    expect(participationCommand("battle my photos")).toBeUndefined();
    expect(participationCommand("battle sam")).toBeUndefined();
  });
});
