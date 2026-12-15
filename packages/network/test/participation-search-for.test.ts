import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand search for suggestions", () => {
  test("search for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("search for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("search for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("search for without a category opens nothing", () => {
    expect(participationCommand("search for my photos")).toBeUndefined();
    expect(participationCommand("search for sam")).toBeUndefined();
  });
});
