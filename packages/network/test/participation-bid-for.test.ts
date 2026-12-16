import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand bid for suggestions", () => {
  test("bid for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bid for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bid for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("bid for without a category opens nothing", () => {
    expect(participationCommand("bid for my photos")).toBeUndefined();
    expect(participationCommand("bid for sam")).toBeUndefined();
  });
});
