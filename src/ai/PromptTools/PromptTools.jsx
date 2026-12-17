import { useTranslation } from "react-i18next";
import { EnterIcon } from "@components/icons";
import { MODELS, useModel } from "../model";
import styles from "./tools.module.css";

// What sits under a prompt box, at the right end of the row under it: the model Claude Code is run
// with (one choice for every prompt box, kept in this browser; see ../model.js), and a small enter
// button that does what enter (or the box's own key) does there: onSubmit. Neither takes the focus
// from the box: the keyboard stays in the text.
export default function PromptTools({ onSubmit, disabled = false, className = "" }) {
  const { t } = useTranslation();
  const [model, setModel] = useModel();
  const known = !model || MODELS.some((m) => m.value === model);
  return (
    <div className={`${styles.tools} ${className}`}>
      <select className={styles.model} value={model} tabIndex={-1} title={t("ai.model")} aria-label={t("ai.model")} onChange={(e) => setModel(e.target.value)}>
        <option value="">{t("ai.modelDefault")}</option>
        {MODELS.map((m) => (
          <option key={m.value} value={m.value}>
            {m.label}
          </option>
        ))}
        {!known && <option value={model}>{model}</option>}
      </select>
      <button
        type="button"
        className={styles.send}
        tabIndex={-1}
        disabled={disabled}
        title={t("ai.send")}
        aria-label={t("ai.send")}
        onMouseDown={(e) => e.preventDefault()} // the box keeps the focus
        onClick={onSubmit}
      >
        <EnterIcon />
      </button>
    </div>
  );
}
