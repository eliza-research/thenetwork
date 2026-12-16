import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand plead for suggestions", () => {
  test("plead for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("plead for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("plead for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("plead for without a category opens nothing", () => {
    expect(participationCommand("plead for my photos")).toBeUndefined();
    expect(participationCommand("plead for sam")).toBeUndefined();
  });
});
