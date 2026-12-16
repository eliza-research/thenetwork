import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand argue for suggestions", () => {
  test("argue for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("argue for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("argue for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("argue for without a category opens nothing", () => {
    expect(participationCommand("argue for my photos")).toBeUndefined();
    expect(participationCommand("argue for sam")).toBeUndefined();
  });
});
