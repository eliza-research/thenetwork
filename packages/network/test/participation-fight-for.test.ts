import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand fight for suggestions", () => {
  test("fight for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fight for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fight for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("fight for without a category opens nothing", () => {
    expect(participationCommand("fight for my photos")).toBeUndefined();
    expect(participationCommand("fight for sam")).toBeUndefined();
  });
});
