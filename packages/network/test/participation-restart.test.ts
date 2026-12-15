import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand restart suggestions", () => {
  test("restart reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("restart dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("restart work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("restart without a category opens nothing", () => {
    expect(participationCommand("restart my photos")).toBeUndefined();
    expect(participationCommand("restart sam")).toBeUndefined();
  });
});
