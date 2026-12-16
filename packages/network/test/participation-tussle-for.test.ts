import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand tussle for suggestions", () => {
  test("tussle for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("tussle for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("tussle for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("tussle for without a category opens nothing", () => {
    expect(participationCommand("tussle for my photos")).toBeUndefined();
    expect(participationCommand("tussle for sam")).toBeUndefined();
  });
});
