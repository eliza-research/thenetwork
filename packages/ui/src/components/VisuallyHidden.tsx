import type { ComponentProps } from "react";
import { cn } from "../lib/cn.ts";

export type VisuallyHiddenProps = ComponentProps<"span">;

/** Text that a screen reader reads and the screen does not show, such as the name of a visual. */
export function visuallyHiddenLabelOf(label: string | undefined): string | undefined {
  return label?.trim() || undefined;
}

export function VisuallyHidden({ className, "aria-label": ariaLabel, ...props }: VisuallyHiddenProps) {
  return <span aria-label={visuallyHiddenLabelOf(ariaLabel)} className={cn("sr-only", className)} {...props} />;
}
