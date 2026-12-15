import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand laud suggestions", () => {
  test("laud reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("laud dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("laud work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("laud without a category opens nothing", () => {
    expect(participationCommand("laud my photos")).toBeUndefined();
    expect(participationCommand("laud sam")).toBeUndefined();
  });
});
