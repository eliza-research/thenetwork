import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand dying for suggestions", () => {
  test("dying for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("dying for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("dying for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("dying for without a category opens nothing", () => {
    expect(participationCommand("dying for my photos")).toBeUndefined();
    expect(participationCommand("dying for sam")).toBeUndefined();
  });
});
