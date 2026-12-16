import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/cn.ts";

export type VisuallyHiddenProps = ComponentProps<"span">;

/** Text that a screen reader reads and the screen does not show, such as the name of a visual. */
export function visuallyHiddenTextOf(children: ReactNode): ReactNode {
  return typeof children === "string" ? children.trim() : children;
}

export function VisuallyHidden({ className, children, ...props }: VisuallyHiddenProps) {
  return <span className={cn("sr-only", className)} {...props}>{visuallyHiddenTextOf(children)}</span>;
}
