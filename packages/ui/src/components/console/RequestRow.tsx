// spec/consoleWorkspace.md, "The request segments group the outcomes"
import type { ComponentProps, ReactNode } from "react";
import type { RequestOutcome, RequestSegment } from "../../../../core/src/generated/consoleWorkspace.ts";
import { TableRow } from "../Table.tsx";
import { DataCell, type DataColumn } from "./DataTable.tsx";
import type { SegmentOption } from "./Segments.tsx";
import { StatusMark, type StatusTone } from "./StatusMark.tsx";

/** The request segments for a `Segments` row, in order; filter the rows with the generated `requestShown(outcome, segment)`. */
export const requestSegmentOptions: (SegmentOption & { value: RequestSegment })[] = Object.freeze([
  Object.freeze({ value: "OpenSegment", label: "Open" }),
  Object.freeze({ value: "FulfilledSegment", label: "Fulfilled" }),
  Object.freeze({ value: "NoneSegment", label: "None" }),
  Object.freeze({ value: "AnsweredSegment", label: "Answered" }),
  Object.freeze({ value: "AllSegment", label: "All" }),
]) as (SegmentOption & { value: RequestSegment })[];

/** The columns of a request table, for `DataTable`. */
export const requestColumns: DataColumn[] = Object.freeze([
  Object.freeze({ key: "opened", label: "Opened" }),
  Object.freeze({ key: "member", label: "Member" }),
  Object.freeze({ key: "asked", label: "Asked for" }),
  Object.freeze({ key: "outcome", label: "Outcome" }),
  Object.freeze({ key: "tries", label: "Tries", numeric: true }),
  Object.freeze({ key: "age", label: "Age", numeric: true }),
  Object.freeze({ key: "open", label: "Opportunity", hideLabel: true }),
]) as DataColumn[];

const outcomeTone: Record<RequestOutcome, StatusTone> = {
  ProbingOutcome: "neutral",
  OpenOutcome: "warn",
  FulfilledOutcome: "ok",
  BookedOutcome: "ok",
  NoneOutcome: "neutral",
  AnsweredOutcome: "ok",
};

export type RequestRowProps = Omit<ComponentProps<"tr">, "children"> & {
  /** When the request opened. */
  opened: string;
  /** The member, as a `MemberLink`. */
  member: ReactNode;
  /** What the member asked for, never their own words. */
  label: string;
  /** The category, and "plans" for a plans request. */
  detail?: string;
  /** The outcome. Its shape and color show it; `outcomeLabel` is its name. */
  outcome: RequestOutcome;
  /** The outcome word, such as "fulfilled". */
  outcomeLabel: string;
  tries: number;
  /** The age, or the hours to fulfil. */
  age: string;
  /** What `age` measures, shown on hover. */
  ageTitle?: string;
  /** The opportunity of the request, as an `OpportunityLink`. */
  open?: ReactNode;
};

/**
 * One member request in a `DataTable` with `requestColumns`.
 * @model spec/consoleWorkspace.md
 */
export function RequestRow({ opened, member, label, detail, outcome, outcomeLabel, tries, age, ageTitle, open, ...props }: RequestRowProps) {
  return (
    <TableRow {...props}>
      <DataCell muted>{opened}</DataCell>
      <DataCell>{member}</DataCell>
      <DataCell>
        {label}
        {detail ? <span className="text-muted-foreground"> · {detail}</span> : null}
      </DataCell>
      <DataCell>
        <StatusMark tone={outcomeTone[outcome]} label={outcomeLabel} showLabel />
      </DataCell>
      <DataCell numeric>{tries}</DataCell>
      <DataCell numeric title={ageTitle}>
        {age}
      </DataCell>
      <DataCell>{open}</DataCell>
    </TableRow>
  );
}
