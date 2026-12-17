import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand captivated by suggestions", () => {
  test("captivated by reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("captivated by dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("captivated by work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("captivated by without a category opens nothing", () => {
    expect(participationCommand("captivated by my photos")).toBeUndefined();
    expect(participationCommand("captivated by sam")).toBeUndefined();
  });
});
