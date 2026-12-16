import type { ComponentProps } from "react";
import { cn } from "../../lib/cn.ts";

export function hasVisibleChildren(children: unknown): boolean {
  if (children === null || children === undefined || typeof children === "boolean") return false;
  if (typeof children === "string") return children.replace(/[\u200b-\u200d\u2060\ufeff]/g, "").trim().length > 0;
  if (Array.isArray(children)) return children.some((child) => hasVisibleChildren(child));
  return true;
}

export type KpiGridProps = ComponentProps<"div"> & {
  /** Two narrow columns, for a section beside others. */
  compact?: boolean;
};

/** A grid of `Kpi` numbers. */
export function KpiGrid({ compact = false, className, children, ...props }: KpiGridProps) {
  if (!hasVisibleChildren(children)) return null;
  return (
    <div className={cn("grid gap-3", compact ? "grid-cols-2" : "grid-cols-2 sm:grid-cols-3", className)} {...props}>
      {children}
    </div>
  );
}
