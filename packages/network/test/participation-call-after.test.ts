import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand call after suggestions", () => {
  test("call after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("call after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("call after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("call after without a category opens nothing", () => {
    expect(participationCommand("call after my photos")).toBeUndefined();
    expect(participationCommand("call after sam")).toBeUndefined();
  });
});
