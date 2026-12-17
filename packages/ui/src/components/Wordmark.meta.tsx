import { friendsBrand, ntwrkBrand, peonBrand, slopBrand } from "@thenetwork/core/rules/brandIdentity";
import type { ComponentMeta } from "../lib/meta.ts";
import type { WordmarkProps } from "./Wordmark.tsx";

export const meta: ComponentMeta<WordmarkProps> = {
  args: { brand: ntwrkBrand },
  examples: { "slop.date": { brand: slopBrand }, "peon.biz": { brand: peonBrand }, "friends.help": { brand: friendsBrand } },
};
