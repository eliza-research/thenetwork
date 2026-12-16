import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand allow again suggestions", () => {
  test("allow again reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("allow again dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("allow again work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("allow again without a category opens nothing", () => {
    expect(participationCommand("allow again my photos")).toBeUndefined();
    expect(participationCommand("allow again sam")).toBeUndefined();
  });
});
