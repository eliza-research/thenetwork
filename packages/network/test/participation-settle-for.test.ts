import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand settle for suggestions", () => {
  test("settle for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("settle for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("settle for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("settle for without a category opens nothing", () => {
    expect(participationCommand("settle for my photos")).toBeUndefined();
    expect(participationCommand("settle for sam")).toBeUndefined();
  });
});
