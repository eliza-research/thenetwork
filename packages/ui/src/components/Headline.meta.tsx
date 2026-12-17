import { ntwrkBrand, slopBrand } from "@thenetwork/core/rules/brandIdentity";
import type { ComponentMeta } from "../lib/meta.ts";
import type { HeadlineProps } from "./Headline.tsx";

export const meta: ComponentMeta<HeadlineProps> = {
  args: { lead: ntwrkBrand.headlineLead, mark: ntwrkBrand.headlineMark, tail: ntwrkBrand.headlineTail },
  examples: { Long: { lead: slopBrand.headlineLead, mark: slopBrand.headlineMark, tail: slopBrand.headlineTail } },
};
