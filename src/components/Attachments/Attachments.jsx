import { useTranslation } from "react-i18next";
import { useEffect, useMemo, useRef, useState } from "react";
import { withKey } from "@utils/keys";
import { MinusIcon, PlusIcon, XIcon } from "@components/icons";
import { fileUrl } from "@utils/api";
import { FileName } from "@ui";
import { fileRows, formatSize, previewKind } from "@utils/task";
import styles from "./attachments.module.css";

const NONE_OPEN = new Set();

// The files in a task folder, plus a drop zone to add more. `files` are the saved ones
// ({ name, rel, size, isDir }) and link to the file; `pending` are File objects not uploaded yet
// (a new task gets its files once it is created), which link to the browser's copy of the file
// ({ name, size, url, local: true } to onPreview). A PDF, image or text file opens in onPreview;
// any other file opens in a new tab. A folder that is synced comes with its `children` (see
// listFiles in server/index.js) and opens and closes with the + / − at its left (`open`, the rels
// of the folders opened, and onToggle(rel), see useTaskFiles); what is in an open one is listed
// under it, indented, as the attachments are. Each row, a folder's too, has its × (onRemove(file),
// which asks first; a folder goes with all that is in it).
// `bare`: no drop zone is drawn and nothing invites to pick files, the list alone under its title,
// and nothing at all while there is no file (and none is being uploaded): the files are dropped on
// the text the list is under, which adds them (the caller's doing, see TaskPanel and TaskEditorModal).
export default function Attachments({ className, space, files, pending = [], busy, bare, selectedRel, open = NONE_OPEN, onToggle, onAdd, onRemove, onRemovePending, onPreview }) {
  const { t } = useTranslation();
  const inputRef = useRef(null);
  const [over, setOver] = useState(false);
  const rows = useMemo(() => fileRows(files, open), [files, open]);
  // with a folder to open, every name moves right by the + / −'s width, so folders and files line up
  const tree = files.some((f) => f.children);
  // the files not uploaded yet open from the browser's own copy, as a saved one opens from its rel
  // (a PDF, image or text file in onPreview, marked `local`: there is no file to write to yet)
  const pendingUrls = useMemo(() => pending.map((f) => URL.createObjectURL(f)), [pending]);
  useEffect(() => () => pendingUrls.forEach((u) => URL.revokeObjectURL(u)), [pendingUrls]);

  const add = (list) => {
    const picked = Array.from(list || []);
    if (picked.length) onAdd(picked);
  };

  if (bare && !busy && files.length + pending.length === 0) return null;

  return (
    <div className={[styles.root, className].filter(Boolean).join(" ")}>
      <div className={styles.title}>{t("attach.title")}</div>
      <div
        className={bare ? styles.list : styles.drop}
        data-over={over}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation(); // the panel around takes drops too, and would upload the files again
          setOver(false);
          add(e.dataTransfer.files);
        }}
      >
        {files.length + pending.length > 0 && (
          <ul className={styles.files} data-tree={tree}>
            {rows.map((f) => (
              <li key={f.rel} data-selected={f.rel === selectedRel} style={{ "--depth": f.depth }}>
                {f.children && (
                  <button
                    type="button"
                    className={styles.toggle}
                    onClick={() => onToggle?.(f.rel)}
                    aria-expanded={open.has(f.rel)}
                    aria-label={t(open.has(f.rel) ? "attach.collapse" : "attach.expand", { name: f.name })}
                  >
                    {open.has(f.rel) ? <MinusIcon /> : <PlusIcon />}
                  </button>
                )}
                {f.isDir ? (
                  <span className={styles.fileName}>{f.name}/</span>
                ) : (
                  <a
                    className={styles.fileName}
                    href={fileUrl(space, f.rel)}
                    title={f.name}
                    target="_blank"
                    rel="noreferrer"
                    onClick={(e) => {
                      if (!onPreview || !previewKind(f.name)) return;
                      e.preventDefault();
                      e.currentTarget.blur(); // a focused link would keep space and enter from closing the preview
                      onPreview(f);
                    }}
                  >
                    <FileName name={f.name} />
                  </a>
                )}
                <span className={`muted ${styles.fileMeta}`}>{f.isDir ? t("attach.folder") : formatSize(f.size)}</span>
                <button type="button" className={styles.fileRemove} onClick={() => onRemove(f)} disabled={busy} title={withKey(t("attach.remove", { name: f.name }), "d")} aria-label={t("attach.remove", { name: f.name })}>
                  <XIcon />
                </button>
              </li>
            ))}
            {pending.map((f, i) => (
              <li key={`${f.name}-${i}`}>
                <a
                  className={styles.fileName}
                  href={pendingUrls[i]}
                  title={f.name}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => {
                    if (!onPreview || !previewKind(f.name)) return;
                    e.preventDefault();
                    e.currentTarget.blur();
                    onPreview({ name: f.name, size: f.size, url: pendingUrls[i], local: true });
                  }}
                >
                  <FileName name={f.name} />
                </a>
                <span className={`muted ${styles.fileMeta}`}>{formatSize(f.size)}</span>
                <button type="button" className={styles.fileRemove} onClick={() => onRemovePending(i)} aria-label={t("attach.remove", { name: f.name })}>
                  <XIcon />
                </button>
              </li>
            ))}
          </ul>
        )}
        {bare ? (
          busy && <p className="muted">{t("attach.uploading")}</p>
        ) : (
          <p className={`muted ${styles.dropHint}`}>
            {busy ? (
              t("attach.uploading")
            ) : (
              <>
                {t("attach.drop")}{" "}
                <button type="button" className={styles.pick} onClick={() => inputRef.current?.click()}>
                  {t("attach.choose")}
                </button>
              </>
            )}
          </p>
        )}
        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            add(e.target.files);
            e.target.value = "";
          }}
        />
      </div>
    </div>
  );
}
