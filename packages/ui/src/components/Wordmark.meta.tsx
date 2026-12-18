import { friendshipBrand, ntwrkBrand, careerBrand, loveBrand } from "@thenetwork/core/rules/brandIdentity";
import type { ComponentMeta } from "../lib/meta.ts";
import type { WordmarkProps } from "./Wordmark.tsx";

export const meta: ComponentMeta<WordmarkProps> = {
  args: { brand: ntwrkBrand },
  examples: { "slop.date": { brand: loveBrand }, "peon.biz": { brand: careerBrand }, "friends.help": { brand: friendshipBrand } },
};
