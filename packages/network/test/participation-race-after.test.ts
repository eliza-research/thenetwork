import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand race after suggestions", () => {
  test("race after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("race after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("race after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("race after without a category opens nothing", () => {
    expect(participationCommand("race after my photos")).toBeUndefined();
    expect(participationCommand("race after sam")).toBeUndefined();
  });
});
