import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand duel for suggestions", () => {
  test("duel for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("duel for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("duel for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("duel for without a category opens nothing", () => {
    expect(participationCommand("duel for my photos")).toBeUndefined();
    expect(participationCommand("duel for sam")).toBeUndefined();
  });
});
