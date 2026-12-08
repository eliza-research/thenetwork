import { expect, test } from "vitest";
import { photoReportReply } from "../service/photoRelayFlow.ts";

test("a greeting-headed photo report answer reads as the report", () => {
  expect(photoReportReply("REPORT")).toBe(true);
  expect(photoReportReply("report.")).toBe(true);
  expect(photoReportReply("hey, REPORT")).toBe(true);
  expect(photoReportReply("hi, report")).toBe(true);
  expect(photoReportReply("hello, report")).toBe(true);
  expect(photoReportReply("hey report")).toBe(true);
  expect(photoReportReply("hi! report.")).toBe(true);
  expect(photoReportReply("Hello, REPORT!")).toBe(true);
});

test("a greeting head does not turn other talk into a photo report", () => {
  expect(photoReportReply("hey")).toBe(false);
  expect(photoReportReply("hi there")).toBe(false);
  expect(photoReportReply("hello maya")).toBe(false);
  expect(photoReportReply("hey hey, report")).toBe(false);
  expect(photoReportReply("hey, report?")).toBe(false);
  expect(photoReportReply("hi, report him")).toBe(false);
  expect(photoReportReply("hello, don't report")).toBe(false);
  expect(photoReportReply("hey, she said report")).toBe(false);
  expect(photoReportReply("hi, report later")).toBe(false);
});
