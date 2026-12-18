// spec/consolePanels.md, "Compare opens only with two runs, and a third pick drops the oldest"
import { initial, pickRun, receiveRuns, type RunCompare } from "../../../packages/core/src/generated/consolePanels.ts";

export interface RunCompareSelection {
  model: RunCompare;
  ids: string[];
}

/** The range and focus can replace runs without changing the number of rows. */
export function reconcileRunCompare(selection: RunCompareSelection, visible: readonly { id: string }[]): RunCompareSelection {
  const visibleIds = new Set(visible.map(run => run.id));
  // The same run can appear twice when the range and focus lists overlap: it is one
  // run, so it cannot open a compare against itself, and a pick of it counts once.
  const ids = visibleIds.size >= 2 ? [...new Set(selection.ids.filter(id => visibleIds.has(id)))] : [];
  if (selection.model.runTotal === visibleIds.size && ids.length === selection.ids.length) return selection;

  let panels = receiveRuns({ ...initial, runs: selection.model }, visibleIds.size);
  if (panels.runs.comparing) {
    for (let removed = ids.length; removed < selection.ids.length; removed++) panels = pickRun(panels, true);
  }
  return { model: panels.runs, ids };
}
