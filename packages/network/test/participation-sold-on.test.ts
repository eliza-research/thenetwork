import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand sold on suggestions", () => {
  test("sold on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sold on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sold on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("sold on without a category opens nothing", () => {
    expect(participationCommand("sold on my photos")).toBeUndefined();
    expect(participationCommand("sold on sam")).toBeUndefined();
  });
});
