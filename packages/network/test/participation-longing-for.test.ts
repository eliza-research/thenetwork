import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand longing for suggestions", () => {
  test("longing for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("longing for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("longing for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("longing for without a category opens nothing", () => {
    expect(participationCommand("longing for my photos")).toBeUndefined();
    expect(participationCommand("longing for sam")).toBeUndefined();
  });
});
