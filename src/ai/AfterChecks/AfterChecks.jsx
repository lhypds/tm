import { useTranslation } from "react-i18next";
import { Checkbox } from "@ui";

// What Claude can be told to do with its changes once the work is done, in the order it is done:
// "branch" switch to a new branch before the work (alone, nothing is committed), "push" commit and push, "pr" a pull request. Any of them, or none; ticked
// together they are one string, in this order, joined by commas ("branch,push"), as ai/task.js
// afterOf reads it. null is nothing.
export const AFTER_STEPS = ["branch", "push", "pr", "merge"]; // "merge" merges the pull request (see ai/task.js)

// `after` (a string as above, null, anything else) as the steps it names, in their order.
export const afterSteps = (after) => {
  const given = typeof after === "string" ? after.split(",") : [];
  return AFTER_STEPS.filter((s) => given.includes(s));
};

// `after` with `step` ticked (`on`) or not: the string, or null when no step is left.
export const withStep = (after, step, on) => {
  const steps = afterSteps(after).filter((s) => s !== step);
  if (on) steps.push(step);
  return AFTER_STEPS.filter((s) => steps.includes(s)).join(",") || null;
};

const LABELS = { push: "ai.afterPush", branch: "ai.afterBranch", pr: "ai.afterPr", merge: "ai.afterMerge" };
export const SHOWN = ["branch", "push", "pr", "merge"]; // as they are laid out, left to right

// The four checkboxes under a prompt, "New branch", "Commit & Push", "Create PR" and "Merge", each on its
// own: `after` is what they say (see above), onChange(after) gets it as one is ticked or unticked.
// They come side by side, without a box of their own: the caller lays them out. `cursor` is the
// index of the one the keys are on (see SHOWN), which has `cursorClassName` too.
export default function AfterChecks({ after, onChange, disabled = false, className, cursor = null, cursorClassName }) {
  const { t } = useTranslation();
  const steps = afterSteps(after);
  return SHOWN.map((step, i) => (
    <Checkbox key={step} className={[className, i === cursor && cursorClassName].filter(Boolean).join(" ") || undefined} checked={steps.includes(step)} disabled={disabled} onChange={(on) => onChange(withStep(after, step, on))}>
      {t(LABELS[step])}
    </Checkbox>
  ));
}
