import type { ComponentProps } from "react";
import { cn } from "../../lib/cn.ts";

export type KpiGridProps = ComponentProps<"div"> & {
  /** Two narrow columns, for a section beside others. */
  compact?: boolean;
};

/** A grid of `Kpi` numbers. */
export function kpiGridLabelOf(label: string | undefined): string | undefined {
  return label?.trim() || undefined;
}

export function kpiGridRoleOf(label: string | undefined, role: string | undefined, labelledBy?: string | undefined): string | undefined {
  return role?.trim() ? role : (kpiGridLabelOf(label) || kpiGridLabelOf(labelledBy) ? "region" : undefined);
}

export function KpiGrid({ compact = false, className, "aria-label": ariaLabel, "aria-labelledby": ariaLabelledBy, role, ...props }: KpiGridProps) {
  return <div aria-label={kpiGridLabelOf(ariaLabel)} aria-labelledby={kpiGridLabelOf(ariaLabelledBy)} role={kpiGridRoleOf(ariaLabel, role, ariaLabelledBy)} className={cn("grid gap-3", compact ? "grid-cols-2" : "grid-cols-2 sm:grid-cols-3", className)} {...props} />;
}
