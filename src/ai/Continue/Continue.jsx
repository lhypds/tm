import { useTranslation } from "react-i18next";
import { useState } from "react";
import { TextArea } from "@ui";
import { XIcon } from "@components/icons";
import styles from "./continue.module.css";

// Under a run that is over, in the run dialog and in the Machine runs dialog's right side: a box to go
// on with its conversation, as tall as the Machine runs dialog's prompt. Enter sends what is typed
// (⌘ / ctrl + enter, or shift + enter, makes a new line) as the run's next message, with the files
// given with it: files and images dropped on the box, or pasted into it, are listed under it by name,
// each with a cross that takes it back (onSend(text, files), resolving to whether it was taken: the box
// and the list are emptied then). The files go into the folder of that turn, in the run's own (see
// ai/session.js continueRun), and Claude is told to read them. Files alone can be sent, with nothing
// typed.
export default function Continue({ onSend }) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const [files, setFiles] = useState([]); // the Files to give with the message
  const [over, setOver] = useState(false); // a file is being dragged over the box
  const [busy, setBusy] = useState(false);
  const send = async () => {
    if (busy || (!text.trim() && !files.length)) return;
    setBusy(true);
    try {
      if (await onSend(text, files)) {
        setText("");
        setFiles([]);
      }
    } finally {
      setBusy(false);
    }
  };
  const add = (list) => {
    const given = [...(list || [])];
    if (given.length) setFiles((old) => [...old, ...given]);
    return given.length > 0;
  };
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  return (
    <div
      className={styles.continueWrap}
      data-over={over}
      onDragOver={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        setOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOver(false);
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        setOver(false);
        add(e.dataTransfer.files);
      }}
    >
      <TextArea
        value={text}
        className={styles.continue}
        placeholder={t("machines.continueHint")}
        minHeight={68}
        aria-label={t("machines.continue")}
        disabled={busy}
        onChange={(e) => setText(e.target.value)}
        onPaste={(e) => {
          // an image copied, or files: given with the message, not pasted as text
          if (add(e.clipboardData?.files)) e.preventDefault();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            if (!document.execCommand("insertText", false, "\n")) e.currentTarget.setRangeText("\n", e.currentTarget.selectionStart, e.currentTarget.selectionEnd, "end");
          } else if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }}
      />
      <Given files={files} busy={busy} onRemove={(i) => setFiles((old) => old.filter((_, k) => k !== i))} />
    </div>
  );
}

// The Files to give with a prompt or a message, by name under its box, each with a cross that takes
// it back (onRemove(index)); nothing while there is none.
export function Given({ files, busy, onRemove }) {
  const { t } = useTranslation();
  if (!files.length) return null;
  return (
    <ul className={styles.given}>
      {files.map((f, i) => (
        <li key={i} className={styles.givenFile}>
          <span className={styles.givenName} title={f.name}>
            {f.name}
          </span>
          <button type="button" className={styles.givenRemove} tabIndex={-1} disabled={busy} onClick={() => onRemove(i)} title={t("machines.removeFile", { name: f.name })} aria-label={t("machines.removeFile", { name: f.name })}>
            <XIcon />
          </button>
        </li>
      ))}
    </ul>
  );
}
