import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand burn for suggestions", () => {
  test("burn for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("burn for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("burn for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("burn for without a category opens nothing", () => {
    expect(participationCommand("burn for my photos")).toBeUndefined();
    expect(participationCommand("burn for sam")).toBeUndefined();
  });
});
