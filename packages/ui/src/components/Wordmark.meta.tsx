import { friendshipBrand, ntwrkBrand, careerBrand, loveBrand } from "../../../core/src/generated/brandIdentity.ts";
import type { ComponentMeta } from "../lib/meta.ts";
import type { WordmarkProps } from "./Wordmark.tsx";

export const meta: ComponentMeta<WordmarkProps> = {
  args: { brand: ntwrkBrand },
  examples: { "slop.date": { brand: loveBrand }, "peon.biz": { brand: careerBrand }, "friends.help": { brand: friendshipBrand } },
};
