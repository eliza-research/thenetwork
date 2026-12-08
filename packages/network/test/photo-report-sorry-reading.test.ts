import { expect, test } from "vitest";
import { photoReportReply } from "../service/photoRelayFlow.ts";

test("a sorry-headed photo report answer reads as the report", () => {
  expect(photoReportReply("REPORT")).toBe(true);
  expect(photoReportReply("sorry, REPORT")).toBe(true);
  expect(photoReportReply("sorry, report")).toBe(true);
  expect(photoReportReply("sorry report")).toBe(true);
  expect(photoReportReply("sorry! report.")).toBe(true);
  expect(photoReportReply("Sorry, REPORT!")).toBe(true);
  expect(photoReportReply("i'm sorry, report")).toBe(true);
  expect(photoReportReply("  I’m sorry, report.  ")).toBe(true);
  expect(photoReportReply("so sorry, report")).toBe(true);
  expect(photoReportReply("sorry about that, report")).toBe(true);
});

test("a sorry head does not turn other photo talk into a report", () => {
  expect(photoReportReply("sorry")).toBe(false);
  expect(photoReportReply("sorry about that")).toBe(false);
  expect(photoReportReply("sorry maya")).toBe(false);
  expect(photoReportReply("sorry sorry, report")).toBe(false);
  expect(photoReportReply("sorry, report?")).toBe(false);
  expect(photoReportReply("sorry, report him")).toBe(false);
  expect(photoReportReply("sorry, don't report")).toBe(false);
  expect(photoReportReply("sorry, she said report")).toBe(false);
  expect(photoReportReply("sorry, report later")).toBe(false);
  expect(photoReportReply("sorry, report if it rains")).toBe(false);
});
