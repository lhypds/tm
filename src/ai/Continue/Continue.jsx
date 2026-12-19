import { useTranslation } from "react-i18next";
import { useEffect, useState } from "react";
import { Checkbox, TextArea } from "@ui";
import { XIcon } from "@components/icons";
import PromptTools from "../PromptTools";
import styles from "./continue.module.css";

// Under a run's transcript, at the bottom of the run dialog and of the Machine runs dialog's right
// side, there whether the run goes or is over: a box to go on with its conversation, as tall as the
// Machine runs dialog's prompt. Enter sends what is typed
// (⌘ / ctrl + enter, or shift + enter, makes a new line) as the run's next message (while the run
// still goes, the message waits and is the next turn once this one is done), with the files
// given with it: files and images dropped on the box, or pasted into it, are listed by name under the
// box, each with a cross that takes it back. Under the box too, at the left of that list, three
// checkboxes, what Claude does with its changes once this turn's work is done, as the new task
// dialog has under its prompt: "Commit & Push", "New branch" and "Create PR", one of them or none, ticked
// as the run was told (`after`: "push", "branch", "pr" or null; onSend(text, files, after), resolving to
// whether it was taken: the box and the list are emptied then, the ticks stay). The files go into the
// folder of that turn, in the run's own (see ai/session.js continueRun), and Claude is told to read
// them. Files alone can be sent, with nothing typed.
//
// The same box is, under the Machine runs dialog's right side, the one for a prompt to run on that
// machine alone: `withAfter` false leaves the checkboxes out (a run on no task has no changes to
// commit; onSend(text, files) then), and `placeholder` and `label` say what the box is for, instead
// of continuing the conversation.
//
// Under the box, at the right end of that row: the model Claude is run with, and an enter button
// that sends (see PromptTools).
export default function Continue({ after: given = null, withAfter = true, placeholder, label, onSend }) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const [files, setFiles] = useState([]); // the Files to give with the message
  const [after, setAfter] = useState(given);
  const [over, setOver] = useState(false); // a file is being dragged over the box
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setAfter(given);
  }, [given]);
  const send = async () => {
    if (busy || (!text.trim() && !files.length)) return;
    setBusy(true);
    try {
      if (await (withAfter ? onSend(text, files, after) : onSend(text, files))) {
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
        placeholder={placeholder ?? t("machines.continueHint")}
        minHeight={68}
        aria-label={label ?? t("machines.continue")}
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
      {/* under the box: what to do after, at its right the files given, and at the right end the
          model and enter */}
      <div className={styles.under}>
        {withAfter && (
          <div className={styles.after}>
            <Checkbox checked={after === "push"} disabled={busy} onChange={(on) => setAfter(on ? "push" : null)}>
              {t("ai.afterPush")}
            </Checkbox>
            <Checkbox checked={after === "branch"} disabled={busy} onChange={(on) => setAfter(on ? "branch" : null)}>
              {t("ai.afterBranch")}
            </Checkbox>
            <Checkbox checked={after === "pr"} disabled={busy} onChange={(on) => setAfter(on ? "pr" : null)}>
              {t("ai.afterPr")}
            </Checkbox>
          </div>
        )}
        <Given files={files} busy={busy} onRemove={(i) => setFiles((old) => old.filter((_, k) => k !== i))} />
        <PromptTools disabled={busy || (!text.trim() && !files.length)} onSubmit={send} />
      </div>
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
