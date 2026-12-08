import { expect, test } from "vitest";
import { photoReportReply } from "../service/photoRelayFlow.ts";

test("a sentence-punctuated thanks-headed photo report answer reads as the report", () => {
  expect(photoReportReply("REPORT")).toBe(true);
  expect(photoReportReply("thanks! report")).toBe(true);
  expect(photoReportReply("thanks. report")).toBe(true);
  expect(photoReportReply("thank you! report")).toBe(true);
  expect(photoReportReply("thank you. REPORT.")).toBe(true);
  expect(photoReportReply("thx! report")).toBe(true);
  expect(photoReportReply("thanks!! report")).toBe(true);
  expect(photoReportReply("thanks!, report")).toBe(true);
  expect(photoReportReply("thanks so much! report")).toBe(true);
  expect(photoReportReply("thank you very much. report")).toBe(true);
  expect(photoReportReply("many thanks, report")).toBe(true);
  expect(photoReportReply("many thanks! report")).toBe(true);
});

test("a thanks head does not turn other talk into a photo report", () => {
  expect(photoReportReply("thanks!")).toBe(false);
  expect(photoReportReply("many thanks")).toBe(false);
  expect(photoReportReply("thanks! report?")).toBe(false);
  expect(photoReportReply("thanks. report him")).toBe(false);
  expect(photoReportReply("thanks! don't report")).toBe(false);
  expect(photoReportReply("thanks. she said report")).toBe(false);
  expect(photoReportReply("thanks! report later")).toBe(false);
  expect(photoReportReply("thanks. report if it rains")).toBe(false);
  expect(photoReportReply("no thanks! report")).toBe(false);
});
