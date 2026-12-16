import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand search after suggestions", () => {
  test("search after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("search after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("search after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("search after without a category opens nothing", () => {
    expect(participationCommand("search after my photos")).toBeUndefined();
    expect(participationCommand("search after sam")).toBeUndefined();
  });
});
