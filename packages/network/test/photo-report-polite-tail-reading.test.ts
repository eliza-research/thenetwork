import { expect, test } from "vitest";
import { photoReportReply } from "../service/photoRelayFlow.ts";

test("a many-thanks or ty tailed photo report answer reads as the report", () => {
  expect(photoReportReply("REPORT")).toBe(true);
  expect(photoReportReply("report, many thanks")).toBe(true);
  expect(photoReportReply("report many thanks")).toBe(true);
  expect(photoReportReply("report, many thank you")).toBe(true);
  expect(photoReportReply("report, many thx")).toBe(true);
  expect(photoReportReply("Report, many thanks so much!")).toBe(true);
  expect(photoReportReply("report! many thanks.")).toBe(true);
  expect(photoReportReply("  REPORT, many thanks.  ")).toBe(true);
  expect(photoReportReply("report, ty")).toBe(true);
  expect(photoReportReply("report ty")).toBe(true);
  expect(photoReportReply("REPORT, ty!")).toBe(true);
});

test("a polite tail does not turn other talk into a photo report", () => {
  expect(photoReportReply("many thanks")).toBe(false);
  expect(photoReportReply("ty")).toBe(false);
  expect(photoReportReply("report, many thanks?")).toBe(false);
  expect(photoReportReply("report, many thanks tomorrow")).toBe(false);
  expect(photoReportReply("report, many thanks if it rains")).toBe(false);
  expect(photoReportReply("she said report, many thanks")).toBe(false);
  expect(photoReportReply("report him, many thanks")).toBe(false);
  expect(photoReportReply("don't report, ty")).toBe(false);
  expect(photoReportReply("report, ty please")).toBe(false);
});
