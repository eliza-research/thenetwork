import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand mad for suggestions", () => {
  test("mad for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("mad for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("mad for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("mad for without a category opens nothing", () => {
    expect(participationCommand("mad for my photos")).toBeUndefined();
    expect(participationCommand("mad for sam")).toBeUndefined();
  });
});
