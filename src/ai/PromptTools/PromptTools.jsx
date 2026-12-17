import { useTranslation } from "react-i18next";
import { useEffect, useRef, useState } from "react";
import { EnterIcon } from "@components/icons";
import { MODELS, useModel } from "../model";
import styles from "./tools.module.css";

// What sits under a prompt box, at the right end of the row under it: the model Claude Code is run
// with (one choice for every prompt box, kept in this browser; see ../model.js), and a small enter
// button that does what enter (or the box's own key) does there: onSubmit. Neither takes the focus
// from the box: the keyboard stays in the text.
export default function PromptTools({ onSubmit, disabled = false, className = "" }) {
  const { t } = useTranslation();
  return (
    <div className={`${styles.tools} ${className}`}>
      <ModelPicker />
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

// The model, as the app's own dropdowns are drawn (the language switcher, the Machine runs dialog's
// list of commands): its name in small grey text with an arrow; a click lists the models above it
// in a hairline frame, the one picked inverted, and a click on one picks it. A click elsewhere
// closes the list.
function ModelPicker() {
  const { t } = useTranslation();
  const [model, setModel] = useModel();
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const options = [{ value: "", label: t("ai.modelDefault") }, ...MODELS];
  if (model && !MODELS.some((m) => m.value === model)) options.push({ value: model, label: model });
  const current = options.find((o) => o.value === model) || options[0];

  useEffect(() => {
    if (!open) return undefined;
    const outside = (e) => {
      if (!ref.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  return (
    <div ref={ref} className={styles.picker} data-open={open}>
      <button
        type="button"
        className={styles.trigger}
        tabIndex={-1}
        title={t("ai.model")}
        aria-label={t("ai.model")}
        aria-haspopup="listbox"
        aria-expanded={open}
        onMouseDown={(e) => e.preventDefault()} // the box keeps the focus
        onClick={() => setOpen((v) => !v)}
      >
        <span className={styles.current}>{current.label}</span>
        <svg className={styles.arrow} viewBox="0 0 8 8" aria-hidden="true">
          <path d="M1 3l3 3 3-3" />
        </svg>
      </button>
      {open && (
        <ul className={styles.list} role="listbox">
          {options.map((o) => (
            <li
              key={o.value}
              role="option"
              aria-selected={o.value === current.value}
              className={styles.option}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setModel(o.value);
                setOpen(false);
              }}
            >
              {o.label}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
