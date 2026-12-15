import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand endorse suggestions", () => {
  test("endorse reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("endorse dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("endorse work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("endorse without a category opens nothing", () => {
    expect(participationCommand("endorse my photos")).toBeUndefined();
    expect(participationCommand("endorse sam")).toBeUndefined();
  });
});
