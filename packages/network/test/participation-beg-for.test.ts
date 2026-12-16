import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand beg for suggestions", () => {
  test("beg for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("beg for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("beg for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("beg for without a category opens nothing", () => {
    expect(participationCommand("beg for my photos")).toBeUndefined();
    expect(participationCommand("beg for sam")).toBeUndefined();
  });
});
