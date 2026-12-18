import { expect, test } from "vitest";
import { checkChildcareOrRideshareBoundary } from "../src/exchange.ts";

test("childcare requests naming a daughter or son meet the same boundary", () => {
  expect(checkChildcareOrRideshareBoundary("Can someone watch my daughter after school?")).toMatchObject({ blocked: true, kind: "childcare" });
  expect(checkChildcareOrRideshareBoundary("Please pick up my son from school")).toMatchObject({ blocked: true, kind: "childcare" });
  expect(checkChildcareOrRideshareBoundary("Could you drop off our daughter at school?")).toMatchObject({ blocked: true, kind: "childcare" });
});

test("ordinary adult requests stay outside the childcare boundary", () => {
  expect(checkChildcareOrRideshareBoundary("Can someone watch my apartment while I travel?")).toEqual({ blocked: false });
  expect(checkChildcareOrRideshareBoundary("Please pick up my package from the office")).toEqual({ blocked: false });
  expect(checkChildcareOrRideshareBoundary("My daughter recommended this coffee shop")).toEqual({ blocked: false });
});
