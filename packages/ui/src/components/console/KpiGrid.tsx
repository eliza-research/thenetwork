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

export function kpiGridRoleOf(label: string | undefined, role: string | undefined): string | undefined {
  return role ?? (kpiGridLabelOf(label) ? "region" : undefined);
}

export function KpiGrid({ compact = false, className, "aria-label": ariaLabel, role, ...props }: KpiGridProps) {
  return <div aria-label={kpiGridLabelOf(ariaLabel)} role={kpiGridRoleOf(ariaLabel, role)} className={cn("grid gap-3", compact ? "grid-cols-2" : "grid-cols-2 sm:grid-cols-3", className)} {...props} />;
}
