import type { ComponentProps, ReactNode } from "react";
import * as LabelPrimitive from "@radix-ui/react-label";
import { cn } from "../lib/cn.ts";

export type LabelProps = ComponentProps<typeof LabelPrimitive.Root>;

/** The name of a control: point `htmlFor` at the control's id, or wrap the control. */
export function labelTextOf(children: ReactNode): ReactNode {
  return typeof children === "string" ? children.trim() : children;
}

export function Label({ className, children, ...props }: LabelProps) {
  const shown = labelTextOf(children);
  return (
    <LabelPrimitive.Root
      className={cn("flex items-center gap-2 text-sm font-medium text-foreground has-disabled:text-muted-foreground peer-disabled:text-muted-foreground", className)}
      {...props}
    >
      {shown}
    </LabelPrimitive.Root>
  );
}
