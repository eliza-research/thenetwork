import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand look after suggestions", () => {
  test("look after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("look after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("look after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("look after without a category opens nothing", () => {
    expect(participationCommand("look after my photos")).toBeUndefined();
    expect(participationCommand("look after sam")).toBeUndefined();
  });
});
