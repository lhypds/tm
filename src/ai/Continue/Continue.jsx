import { useTranslation } from "react-i18next";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { TextArea } from "@ui";
import { XIcon } from "@components/icons";
import PromptTools from "../PromptTools";
import AfterChecks, { SHOWN, afterSteps, withStep } from "../AfterChecks";
import styles from "./continue.module.css";

// Under a run's transcript, at the bottom of the run dialog and of the Machine runs dialog's right
// side, there whether the run goes or is over: a box to go on with its conversation, as tall as the
// Machine runs dialog's prompt. Enter, or ⌘ / ctrl + enter, sends what is typed
// (shift + enter makes a new line) as the run's next message (while the run
// still goes, the message waits and is the next turn once this one is done), with the files
// given with it: files and images dropped on the box, or pasted into it, are listed by name under the
// box, each with a cross that takes it back. Under the box too, at the left of that list, three
// checkboxes, what Claude does with its changes once this turn's work is done, as the new task
// dialog has under its prompt: "Commit & Push", "New branch" and "Create PR", each on its own, ticked
// as the run was told (`after`: "branch", "push", "pr", some of them joined by commas, or null; see
// AfterChecks; onSend(text, files, after), resolving to
// whether it was taken: the box and the list are emptied then, the ticks stay). The files go into the
// folder of that turn, in the run's own (see ai/session.js continueRun), and Claude is told to read
// them. Files alone can be sent, with nothing typed.
//
// The same box is, under the Machine runs dialog's right side, the one for a prompt to run on that
// machine alone: `withAfter` false leaves the checkboxes out (a run on no task has no changes to
// commit; onSend(text, files) then), and `placeholder` and `label` say what the box is for, instead
// of continuing the conversation. `withFiles` false takes no files (dropped or pasted, they are left
// alone), as for a tm command typed there.
//
// Under the box, at the right end of that row: the model Claude is run with, and an enter button
// that sends (see PromptTools).
//
// For the keyboard of the dialog it is in: `checkAt` is the index of the checkbox the keys are on
// (null: none), drawn with `checkClassName` too, and the ref's toggle(i) ticks or unticks one;
// `fileAt` the file given the keys are on (drawn with `checkClassName` too), the ref's files() the
// files given and removeFile(i) takes one back; send() sends what is typed (⌘ / ctrl + enter from
// outside the text), and `checks` says whether the box has the checkboxes.
export default forwardRef(function Continue({ after: given = null, withAfter = true, withFiles = true, placeholder, label, onSend, checkAt = null, fileAt = null, checkClassName }, ref) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const [files, setFiles] = useState([]); // the Files to give with the message
  const [after, setAfter] = useState(given);
  const [over, setOver] = useState(false); // a file is being dragged over the box
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setAfter(given);
  }, [given]);
  useImperativeHandle(
    ref,
    () => ({
      toggle: (i) => {
        const step = SHOWN[i];
        if (step && !busy) setAfter((a) => withStep(a, step, !afterSteps(a).includes(step)));
      },
      files: () => files,
      removeFile: (i) => !busy && setFiles((old) => old.filter((_, k) => k !== i)),
      send: () => sendRef.current(),
      checks: withAfter,
    }),
    [busy, files, withAfter],
  );
  const sendRef = useRef(null); // the latest send, for the ref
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
  sendRef.current = send;
  const add = (list) => {
    if (!withFiles) return false;
    const given = [...(list || [])];
    if (given.length) setFiles((old) => [...old, ...given]);
    return given.length > 0;
  };
  const hasFiles = (e) => withFiles && [...(e.dataTransfer?.types || [])].includes("Files");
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
          // enter sends, and so does ⌘ / ctrl + enter; shift + enter makes a new line
          if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }}
      />
      {/* under the box: the files given, one a row; then what to do after, and at the right end the
          model and enter */}
      <Given files={files} busy={busy} cursor={fileAt} cursorClassName={checkClassName} onRemove={(i) => setFiles((old) => old.filter((_, k) => k !== i))} />
      <div className={styles.under}>
        {withAfter && (
          <div className={styles.after}>
            <AfterChecks after={after} disabled={busy} onChange={setAfter} cursor={checkAt} cursorClassName={checkClassName} />
          </div>
        )}
        <PromptTools disabled={busy || (!text.trim() && !files.length)} onSubmit={send} />
      </div>
    </div>
  );
});

// The Files to give with a prompt or a message, by name under its box, one a row, each with a cross
// that takes it back (onRemove(index)); nothing while there is none. `cursor` is the index of the one
// the keys are on, which has `cursorClassName` too.
export function Given({ files, busy, onRemove, cursor = null, cursorClassName }) {
  const { t } = useTranslation();
  if (!files.length) return null;
  return (
    <ul className={styles.given}>
      {files.map((f, i) => (
        <li key={i} className={[styles.givenFile, i === cursor && cursorClassName].filter(Boolean).join(" ")}>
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
