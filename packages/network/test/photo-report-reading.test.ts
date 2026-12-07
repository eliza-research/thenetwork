import { expect, test } from "vitest";
import { photoReportReply } from "../service/photoRelayFlow.ts";

test("a polite photo report answer reads as the report", () => {
  expect(photoReportReply("REPORT")).toBe(true);
  expect(photoReportReply("report please")).toBe(true);
  expect(photoReportReply("REPORT, please")).toBe(true);
  expect(photoReportReply("please report")).toBe(true);
  expect(photoReportReply("please, report")).toBe(true);
  expect(photoReportReply("thanks, report")).toBe(true);
  expect(photoReportReply("report, thanks")).toBe(true);
  expect(photoReportReply("thank you, report please")).toBe(true);
  expect(photoReportReply("thanks so much, report")).toBe(true);
  expect(photoReportReply("report, thanks so much")).toBe(true);
  expect(photoReportReply("thank you very much, report")).toBe(true);
});

test("phrases that are not a direct report answer stay unread", () => {
  expect(photoReportReply("report?")).toBe(false);
  expect(photoReportReply("please")).toBe(false);
  expect(photoReportReply("report him please")).toBe(false);
  expect(photoReportReply("don't report please")).toBe(false);
  expect(photoReportReply("she said report please")).toBe(false);
  expect(photoReportReply("report if it rains")).toBe(false);
  expect(photoReportReply("thanks for reporting")).toBe(false);
  expect(photoReportReply("should I report please")).toBe(false);
});
