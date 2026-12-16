import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand skip after suggestions", () => {
  test("skip after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("skip after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("skip after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("skip after without a category opens nothing", () => {
    expect(participationCommand("skip after my photos")).toBeUndefined();
    expect(participationCommand("skip after sam")).toBeUndefined();
  });
});
