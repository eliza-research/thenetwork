import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand vote for suggestions", () => {
  test("vote for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("vote for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("vote for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("vote for without a category opens nothing", () => {
    expect(participationCommand("vote for my photos")).toBeUndefined();
    expect(participationCommand("vote for sam")).toBeUndefined();
  });
});
