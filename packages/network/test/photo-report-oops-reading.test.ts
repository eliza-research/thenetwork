import { expect, test } from "vitest";
import { photoReportReply } from "../service/photoRelayFlow.ts";

test("an oops-headed photo report answer reads as the report", () => {
  expect(photoReportReply("REPORT")).toBe(true);
  expect(photoReportReply("report.")).toBe(true);
  expect(photoReportReply("oops, REPORT")).toBe(true);
  expect(photoReportReply("oops, report")).toBe(true);
  expect(photoReportReply("oops report")).toBe(true);
  expect(photoReportReply("oops! report.")).toBe(true);
  expect(photoReportReply("Oops. REPORT!")).toBe(true);
  expect(photoReportReply("OOPS, REPORT")).toBe(true);
});

test("an oops head does not turn other talk into a photo report", () => {
  expect(photoReportReply("oops")).toBe(false);
  expect(photoReportReply("oops, my photos")).toBe(false);
  expect(photoReportReply("oops oops, report")).toBe(false);
  expect(photoReportReply("oops, report?")).toBe(false);
  expect(photoReportReply("oops, report him")).toBe(false);
  expect(photoReportReply("oops, don't report")).toBe(false);
  expect(photoReportReply("oops, she said report")).toBe(false);
  expect(photoReportReply("oops, report later")).toBe(false);
  expect(photoReportReply("oops, report if it rains")).toBe(false);
});
