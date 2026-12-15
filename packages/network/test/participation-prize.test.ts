import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand prize suggestions", () => {
  test("prize reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("prize dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("prize work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("prize without a category opens nothing", () => {
    expect(participationCommand("prize my photos")).toBeUndefined();
    expect(participationCommand("prize sam")).toBeUndefined();
  });
});
