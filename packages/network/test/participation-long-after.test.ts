import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand long after suggestions", () => {
  test("long after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("long after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("long after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("long after without a category opens nothing", () => {
    expect(participationCommand("long after my photos")).toBeUndefined();
    expect(participationCommand("long after sam")).toBeUndefined();
  });
});
