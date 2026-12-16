import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand crazy for suggestions", () => {
  test("crazy for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crazy for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crazy for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("crazy for without a category opens nothing", () => {
    expect(participationCommand("crazy for my photos")).toBeUndefined();
    expect(participationCommand("crazy for sam")).toBeUndefined();
  });
});
