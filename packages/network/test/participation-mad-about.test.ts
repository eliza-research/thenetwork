import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand mad about suggestions", () => {
  test("mad about reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("mad about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("mad about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("mad about without a category opens nothing", () => {
    expect(participationCommand("mad about my photos")).toBeUndefined();
    expect(participationCommand("mad about sam")).toBeUndefined();
  });
});
