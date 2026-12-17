import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand bound up in suggestions", () => {
  test("bound up in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bound up in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bound up in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("bound up in without a category opens nothing", () => {
    expect(participationCommand("bound up in my photos")).toBeUndefined();
    expect(participationCommand("bound up in sam")).toBeUndefined();
  });
});
