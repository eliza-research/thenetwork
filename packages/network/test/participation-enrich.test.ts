import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand enrich suggestions", () => {
  test("enrich reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enrich dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enrich work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("enrich without a category opens nothing", () => {
    expect(participationCommand("enrich my photos")).toBeUndefined();
    expect(participationCommand("enrich sam")).toBeUndefined();
  });
});
