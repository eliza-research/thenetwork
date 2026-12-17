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
export function progressOf(value: number | null | undefined, max: number): { done: number | null; max: number } {
  const saneMax = Number.isFinite(max) && max > 0 ? max : 100;
  const done = value == null || !Number.isFinite(value) ? null : Math.min(Math.max(value, 0), saneMax);
  return { done, max: saneMax };
}

export function Progress({ value, max = 100, className, ...props }: ProgressProps) {
  const { done, max: saneMax } = progressOf(value, max);
  return (
    <ProgressPrimitive.Root value={done} max={saneMax} className={cn("h-2 w-full overflow-hidden rounded-lg bg-secondary", className)} {...props}>
      <ProgressPrimitive.Indicator
        className={cn("size-full origin-left bg-primary transition-transform", done === null && "animate-pulse")}
        style={done === null ? undefined : { transform: `scaleX(${done / saneMax})` }}
      />
    </ProgressPrimitive.Root>
  );
}
