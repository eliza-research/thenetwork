import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand reopen suggestions", () => {
  test("reopen reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("reopen dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("reopen work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("reopen without a category opens nothing", () => {
    expect(participationCommand("reopen my photos")).toBeUndefined();
    expect(participationCommand("reopen sam")).toBeUndefined();
  });
});
