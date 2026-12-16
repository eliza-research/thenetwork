import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand dash after suggestions", () => {
  test("dash after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("dash after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("dash after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("dash after without a category opens nothing", () => {
    expect(participationCommand("dash after my photos")).toBeUndefined();
    expect(participationCommand("dash after sam")).toBeUndefined();
  });
});
