import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hungry for suggestions", () => {
  test("hungry for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hungry for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hungry for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hungry for without a category opens nothing", () => {
    expect(participationCommand("hungry for my photos")).toBeUndefined();
    expect(participationCommand("hungry for sam")).toBeUndefined();
  });
});
