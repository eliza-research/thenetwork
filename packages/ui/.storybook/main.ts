import { defineMain } from "../../../.vibestack/packages/vibestack/src/stories/storybook.ts";

export default {
  ...defineMain(import.meta.dirname),
  staticDirs: [{ from: "../../../apps/site/public/fonts", to: "/fonts" }],
};
