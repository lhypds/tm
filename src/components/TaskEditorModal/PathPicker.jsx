import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import styles from "./editor.module.css";

// The path of a new task in the dialog's title, underlined: a click lists `options` (strings) under
// it as the app's menus are (rows with borders, the chosen one inverted), and onChange(option)
// picks one. A search box over the rows, with the caret in it as the list opens, keeps those whose
// text has what is typed (any case). The list is laid on the page, not in the title, which would
// cut it off. While it is open it has the keys before the dialog and the page: up / down choose,
// enter picks, esc closes it (and only it); a click elsewhere closes it too.
export default function PathPicker({ value, options, onChange, label }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? options.filter((o) => o.toLowerCase().includes(q)) : options;
  }, [options, query]);
  const [index, setIndex] = useState(-1);
  const [at, setAt] = useState(null); // where the list goes: under the path, { left, top }
  const triggerRef = useRef(null);
  const listRef = useRef(null);

  const close = () => {
    setOpen(false);
    triggerRef.current?.blur(); // the dialog's keys again
  };
  const pick = (option) => {
    close();
    if (option !== value) onChange(option);
  };

  useLayoutEffect(() => {
    if (!open) return;
    const r = triggerRef.current.getBoundingClientRect();
    setAt({ left: r.left, top: r.bottom + 2 });
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => {
      e.stopPropagation(); // before the dialog's esc and the page's keys
      const key = e.key;
      if (key === "Escape") {
        e.preventDefault();
        close();
      } else if ((key === "ArrowDown" || key === "ArrowUp") && shown.length) {
        e.preventDefault();
        const step = key === "ArrowDown" ? 1 : -1;
        setIndex((i) => (i + step + shown.length) % shown.length);
      } else if (key === "Enter") {
        e.preventDefault();
        if (e.isComposing || e.keyCode === 229) return; // an input method's own enter
        if (shown[index] !== undefined) pick(shown[index]);
      } else if (key === "Tab") {
        close();
      }
    };
    const onDown = (e) => {
      if (!listRef.current?.contains(e.target) && !triggerRef.current?.contains(e.target)) setOpen(false);
    };
    const onMove = () => setOpen(false); // the dialog scrolled or resized: the list would be left behind
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("resize", onMove);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("resize", onMove);
    };
  }, [open, index, shown, value]);

  // the highlight stays in sight as it moves through a long list
  useEffect(() => {
    if (open) listRef.current?.querySelector('li[data-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [open, index, shown]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={styles.wherePick}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={label}
        title={label}
        onClick={() => {
          setQuery("");
          setIndex(Math.max(0, options.indexOf(value)));
          setOpen((o) => !o);
        }}
      >
        {value}
      </button>
      {open &&
        at &&
        createPortal(
          <div ref={listRef} className={styles.pathList} style={{ left: at.left, top: at.top }}>
            <input
              className={styles.pathSearch}
              autoFocus
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setIndex(0);
              }}
              placeholder={t("editor.whereSearch")}
              aria-label={t("editor.whereSearch")}
            />
            <ul role="listbox" aria-label={label}>
              {shown.length === 0 && <li className="muted">{t("editor.whereNone")}</li>}
              {shown.map((option, i) => (
                <li
                  key={option}
                  role="option"
                  aria-selected={option === value}
                  data-selected={i === index}
                  data-current={option === value}
                  onMouseEnter={() => setIndex(i)}
                  onMouseDown={(e) => e.preventDefault()} // the search box keeps the focus until the click
                  onClick={() => pick(option)}
                >
                  {option}
                </li>
              ))}
            </ul>
          </div>,
          document.body,
        )}
    </>
  );
}
