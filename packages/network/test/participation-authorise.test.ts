import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand authorise suggestions", () => {
  test("authorise reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("authorise dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("authorise work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("authorise without a category opens nothing", () => {
    expect(participationCommand("authorise my photos")).toBeUndefined();
    expect(participationCommand("authorise sam")).toBeUndefined();
  });
});
