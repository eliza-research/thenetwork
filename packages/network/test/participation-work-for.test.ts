import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand work for suggestions", () => {
  test("work for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("work for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("work for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("work for without a category opens nothing", () => {
    expect(participationCommand("work for my photos")).toBeUndefined();
    expect(participationCommand("work for sam")).toBeUndefined();
  });
});
