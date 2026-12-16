import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand crawl after suggestions", () => {
  test("crawl after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crawl after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crawl after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("crawl after without a category opens nothing", () => {
    expect(participationCommand("crawl after my photos")).toBeUndefined();
    expect(participationCommand("crawl after sam")).toBeUndefined();
  });
});
