import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wish after suggestions", () => {
  test("wish after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("wish after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("wish after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("wish after without a category opens nothing", () => {
    expect(participationCommand("wish after my photos")).toBeUndefined();
    expect(participationCommand("wish after sam")).toBeUndefined();
  });
});
