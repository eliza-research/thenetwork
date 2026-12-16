import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand contend for suggestions", () => {
  test("contend for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("contend for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("contend for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("contend for without a category opens nothing", () => {
    expect(participationCommand("contend for my photos")).toBeUndefined();
    expect(participationCommand("contend for sam")).toBeUndefined();
  });
});
