import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand crave after suggestions", () => {
  test("crave after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crave after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crave after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("crave after without a category opens nothing", () => {
    expect(participationCommand("crave after my photos")).toBeUndefined();
    expect(participationCommand("crave after sam")).toBeUndefined();
  });
});
