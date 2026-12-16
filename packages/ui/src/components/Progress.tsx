import type { ComponentProps } from "react";
import * as ProgressPrimitive from "@radix-ui/react-progress";
import { cn } from "../lib/cn.ts";

export type ProgressProps = Omit<ComponentProps<typeof ProgressPrimitive.Root>, "children"> & {
  /** How much is done, from 0 to `max`; leave out while the amount is unknown. A value outside 0 to `max` shows as the nearest end. */
  value?: number | null;
  /** The value that means done. */
  max?: number;
};

/** A bar for work whose length is known. Name it with `aria-label`. */
export function progressLabelOf(label: string | undefined): string {
  return label?.trim() || "Progress";
}

export function Progress({ value, max = 100, className, "aria-label": label, ...props }: ProgressProps) {
  const shownLabel = progressLabelOf(label);
  const done = value == null ? null : Math.min(Math.max(value, 0), max);
  return (
    <ProgressPrimitive.Root value={done} max={max} aria-label={shownLabel} className={cn("h-2 w-full overflow-hidden rounded-lg bg-secondary", className)} {...props}>
      <ProgressPrimitive.Indicator
        className={cn("size-full origin-left bg-primary transition-transform", done === null && "animate-pulse")}
        style={done === null ? undefined : { transform: `scaleX(${done / max})` }}
      />
    </ProgressPrimitive.Root>
  );
}
