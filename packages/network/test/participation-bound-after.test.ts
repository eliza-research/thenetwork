import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand bound after suggestions", () => {
  test("bound after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bound after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bound after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("bound after without a category opens nothing", () => {
    expect(participationCommand("bound after my photos")).toBeUndefined();
    expect(participationCommand("bound after sam")).toBeUndefined();
  });
});
