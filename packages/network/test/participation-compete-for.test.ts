import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand compete for suggestions", () => {
  test("compete for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("compete for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("compete for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("compete for without a category opens nothing", () => {
    expect(participationCommand("compete for my photos")).toBeUndefined();
    expect(participationCommand("compete for sam")).toBeUndefined();
  });
});
