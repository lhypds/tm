import { useTranslation } from "react-i18next";
import { useEffect, useRef, useState } from "react";
import { BrainIcon, CodeIcon, FolderIcon, TrashIcon } from "@components/icons";
import Attachments, { liveRun, lastPromptOf } from "@components/Attachments";
import { RunButton, RunList, PromptTools } from "@ai";
import { modKey, withKey } from "@utils/keys";
import { Checkbox } from "@ui";
import styles from "./panel.module.css";

const NO_FILES = [];

// The selected task beside the list: its task.txt as written, editable in place. It is saved
// when the text loses focus or on cmd/ctrl+s; esc ends the edit, saving it. onSave(task, text)
// writes it. When `focusKey` is the task's key, the text named by `focusArea` ("task", or "prompt")
// takes the focus and onFocused is called.
// Under a head like the tree's: "Task", with the folder, the brain and delete at its right, as the
// preview's title has them; onOpenFolder(task) opens the task's folder in the OS file manager,
// onDelete(task) asks before deleting. The brain (onTogglePrompt) shows and hides the task's prompt, its
// prompt.txt (`promptOpen`): the text is then split in two, the prompt under a divider that says
// "Prompt". Opening it makes the file (blank) when the task has none; onSavePrompt(task, text)
// overwrites it as typed, and deletes it when its text is emptied.
// The divider also carries the run button (RunButton), greyed out until the task has a prompt, or
// while `noRunner` says why the task cannot run now (a copy from a machine that is not connected; the
// text is the button's tooltip): onRun(task) starts Claude Code on the task and opens the run's dialog,
// or opens the dialog of the run the task has going (`run`, see useRuns), which the button shows with
// a dot. Under the prompt's text, the files to give with the next run (`promptFiles`, the Files
// dropped there or on the prompt, or picked; onPromptFiles(list) changes them): listed as a new task's
// are, each with its × that takes it back, they wait in the page until the run starts, then go into
// the run's record folder (.claude_<time>), where Claude is told to read them. Then three checkboxes say what Claude does with its changes once the
// work is done (`after`: "push" commits and pushes, "branch" makes a branch, commits and pushes it, "pr"
// makes a branch, commits and opens a pull request, null nothing; onAfter(value) changes it): one of
// them, so ticking one unticks the others. Then the task's past runs (`attachments.runs`, the records kept in its
// folder) are listed as the files are (RunList): a click on one opens it in the dialog (onRun(task, folder)),
// its × removes it (onForgetRun(record), which asks first), and `selectedRun` is the folder of the one
// the keyboard is on (j / k walk them after the prompt), highlighted as a chosen file is.
// `section` is the text the keyboard is on, "task" or "prompt" (null while an attachment is), shown
// by which head is highlighted; onSection(area) is called when a text is clicked into.
// Under the task's text, its attachments, listed while it has any (no drop zone is drawn). The panel
// is two drop areas, each framed by a dashed grey line while a file is dragged over it: the
// task's part (and the heads), where files are uploaded into the task folder, and the prompt's part,
// where they are the files given with the next run (`attachments` is the task's useTaskFiles, which also holds the prompt;
// onPreview(file) opens one, onDeleteFile(file) asks before deleting one, its ×, as d on it does;
// `selectedFile` is the rel of the one the keyboard is on). Files pasted into a text (copied in the
// Finder, or a screenshot) go where files dropped on it would; text pasted goes in as usual.
export default function TaskPanel({
  task,
  loading, // the list is being read (another path, a refresh): no task yet, and it says so
  focused,
  focusKey,
  focusArea,
  onFocused,
  onSave,
  onOpenFolder,
  canCode, // whether the task is a repository's with source code to open: the button is grey when not
  onCode, // (task): its repository's source code in VS Code
  onDelete,
  onPreview,
  onDeleteFile,
  attachments,
  selectedFile,
  promptOpen,
  onTogglePrompt,
  section,
  onSection,
  onSavePrompt,
  run,
  noRunner,
  onRun,
  promptFiles = NO_FILES,
  onPromptFiles,
  after,
  onAfter,
  selectedRun,
  onForgetRun,
}) {
  const { t } = useTranslation();
  const textRef = useRef(null);
  const promptRef = useRef(null);
  const promptSubmit = useRef(null); // the prompt's submit (see PromptText)
  const promptRegion = useRef(null); // the prompt's part: files dropped on it go with the next run
  const [over, setOver] = useState(false); // false, or what files dragged over the panel would be dropped on: "task" or "prompt"
  const onPrompt = (e) => !!promptRegion.current?.contains(e.target);
  const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes("Files");
  const hasPrompt = !!attachments.prompt?.trim(); // not while unread (undefined), without a file (null), or with a blank one
  const focusOf = (area) => !!task && focusKey === task.key && focusArea === area;
  const live = liveRun(attachments, run);

  return (
    <div
      className={styles.root}
      data-over={!!over}
      onDropCapture={() => setOver(false)} // also when a file list inside takes the drop for itself
      onDragOver={(e) => {
        if (!task || !hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        setOver(onPrompt(e) ? "prompt" : "task");
      }}
      onDragLeave={(e) => {
        // leaving for a child keeps the highlight; leaving the panel drops it
        if (!e.currentTarget.contains(e.relatedTarget)) setOver(false);
      }}
      onDrop={(e) => {
        if (!task || !hasFiles(e)) return;
        e.preventDefault();
        setOver(false);
        const files = Array.from(e.dataTransfer.files);
        if (!files.length) return;
        if (onPrompt(e)) onPromptFiles([...promptFiles, ...files]);
        else attachments.add(files);
      }}
    >
      {/* the highlight moves down to the prompt's divider while the keyboard is on the prompt */}
      <div className={styles.bar} data-focused={focused && section !== "prompt"}>
        <span className={styles.barTitle}>{t("panel.heading")}</span>
        <div className={styles.barActions}>
          <button
            type="button"
            className="btn"
            tabIndex={-1}
            disabled={!task || !canCode}
            onClick={(e) => {
              e.currentTarget.blur();
              onCode(task);
            }}
            title={withKey(t("tree.programming"), "e")}
            aria-label={t("tree.programming")}
          >
            <CodeIcon />
          </button>
          <button
            type="button"
            className="btn"
            tabIndex={-1}
            disabled={!task}
            onClick={(e) => {
              e.currentTarget.blur();
              onOpenFolder(task);
            }}
            title={withKey(t("tree.openFolder"), "o")}
            aria-label={t("tree.openFolder")}
          >
            <FolderIcon />
          </button>
          {/* it looks the same shown or hidden (the prompt being there says so), with a dot while the
              task has a prompt.txt. Not kept focused on mousedown: a text being edited saves on the
              blur before the toggle; let go after the click, so space and enter are the page's again. */}
          <button
            type="button"
            className="btn"
            tabIndex={-1}
            disabled={!task}
            data-dot={hasPrompt}
            aria-pressed={promptOpen}
            onClick={(e) => {
              e.currentTarget.blur();
              onTogglePrompt();
            }}
            title={withKey(t(promptOpen ? "panel.hidePrompt" : "panel.showPrompt"), "g")}
            aria-label={t(promptOpen ? "panel.hidePrompt" : "panel.showPrompt")}
          >
            <BrainIcon />
          </button>
          <button
            type="button"
            className="btn"
            tabIndex={-1}
            disabled={!task}
            onClick={(e) => {
              e.currentTarget.blur();
              onDelete(task);
            }}
            title={withKey(t("delete.title"), "d")}
            aria-label={t("delete.title")}
          >
            <TrashIcon />
          </button>
        </div>
      </div>
      {task ? (
        <>
          {/* The task's part: its text, with its files under it. The text is keyed by id, which a
              rename (a new first line) keeps, so saving does not lose the focus. */}
          <div className={styles.region}>
            <TaskText
              key={`${task.space.work}/${task.space.repository || ""}/${task.id}`}
              task={task}
              textRef={textRef}
              focus={focusOf("task")}
              onFocused={onFocused}
              onFocus={() => onSection("task")}
              onSave={onSave}
              onFiles={attachments.add}
            />
            <Attachments
              className={styles.files}
              bare
              space={task.space}
              files={attachments.files}
              selectedRel={selectedFile}
              open={attachments.open}
              onToggle={attachments.toggleDir}
              busy={attachments.uploading}
              onAdd={attachments.add}
              onRemove={onDeleteFile}
              onPreview={onPreview}
            />
            {over === "task" && <div className={styles.dropOverlay} />}
          </div>
          {promptOpen && (
            <>
              <div className={styles.divider} data-focused={focused && section === "prompt"}>
                <span className={styles.barTitle}>{t("panel.prompt")}</span>
                <div className={styles.barActions}>
                  <RunButton run={run} keys={`${modKey}enter`} disabled={!attachments.prompt?.trim()} reason={noRunner} onClick={() => onRun(task)} />
                </div>
              </div>
              {/* The prompt's part: its text, with the task's runs under it when it has had any. */}
              <div className={styles.region} ref={promptRegion}>
                <PromptText
                  key={`prompt:${task.space.work}/${task.space.repository || ""}/${task.id}`}
                  task={task}
                  prompt={attachments.prompt}
                  lastPrompt={lastPromptOf(attachments, run)}
                  lastRun={live ? live.id : attachments.runs?.[0]?.folder}
                  textRef={promptRef}
                  submitRef={promptSubmit}
                  focus={focusOf("prompt")}
                  onFocused={onFocused}
                  onFocus={() => onSection("prompt")}
                  onSave={onSavePrompt}
                  onFiles={(list) => onPromptFiles([...promptFiles, ...list])}
                  onSubmit={() => {
                    const going = !!run && (run.status === "running" || run.status === "queued");
                    if (going || !noRunner) onRun(task);
                  }}
                />
                {/* the files to give with the next run: none saved, they wait here until it starts */}
                <Attachments
                  className={styles.files}
                  space={task.space}
                  bare
                  files={NO_FILES}
                  pending={promptFiles}
                  onAdd={(list) => onPromptFiles([...promptFiles, ...list])}
                  onRemovePending={(i) => onPromptFiles(promptFiles.filter((_, j) => j !== i))}
                  onPreview={onPreview}
                />
                {/* what to do with the changes after the work: one of the three, or none; at the
                    right end the model and enter, which runs the prompt as cmd/ctrl+enter does */}
                <div className={styles.after}>
                  <Checkbox className={styles.afterCheck} checked={after === "push"} onChange={(on) => onAfter(on ? "push" : null)}>
                    {t("ai.afterPush")}
                  </Checkbox>
                  <Checkbox className={styles.afterCheck} checked={after === "branch"} onChange={(on) => onAfter(on ? "branch" : null)}>
                    {t("ai.afterBranch")}
                  </Checkbox>
                  <Checkbox className={styles.afterCheck} checked={after === "pr"} onChange={(on) => onAfter(on ? "pr" : null)}>
                    {t("ai.afterPr")}
                  </Checkbox>
                  <PromptTools disabled={!!noRunner && !(run && (run.status === "running" || run.status === "queued"))} onSubmit={() => promptSubmit.current?.()} />
                </div>
                {over === "prompt" && <div className={styles.dropOverlay} />}
                {attachments.runs?.length > 0 && <RunList className={styles.files} runs={attachments.runs} selectedFolder={selectedRun} onOpen={(r) => onRun(task, r.folder)} onRemove={onForgetRun} />}
              </div>
            </>
          )}
        </>
      ) : (
        <div className={styles.empty}>
          <p className="muted">{t(loading ? "common.loading" : "panel.none")}</p>
        </div>
      )}
    </div>
  );
}

// A text of the panel over its grid, with the gap under it where the grid goes on (see .textWrap in
// the styles): the textarea given, which tells how far it is scrolled as it scrolls. Files pasted
// into it are handed to onFiles(list), not pasted as text (their names).
function GridText({ onFiles, ...props }) {
  return (
    <div className={styles.textWrap}>
      <textarea
        {...props}
        className={styles.text}
        onPaste={(e) => {
          const files = Array.from(e.clipboardData?.files || []);
          if (!files.length) return;
          e.preventDefault();
          onFiles(files);
        }}
        onScroll={(e) => e.currentTarget.parentElement.style.setProperty("--scroll", `${e.currentTarget.scrollTop}px`)}
      />
      <div className={styles.gridFoot} />
    </div>
  );
}

function TaskText({ task, textRef, focus, onFocused, onFocus, onSave, onFiles }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(task.details);
  const sent = useRef(null); // the text last saved, until the list reloads with it

  // Focus with the caret at the end, where the details go.
  useEffect(() => {
    const el = textRef.current;
    if (!focus || !el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    onFocused();
  }, [focus, onFocused, textRef]);

  // Take the reloaded text unless it was typed on since saving.
  useEffect(() => {
    setDraft((d) => (sent.current === null || d === sent.current ? task.details : d));
    sent.current = null;
  }, [task.details]);

  function save() {
    if (draft === task.details || draft === sent.current) return;
    sent.current = draft;
    onSave(task, draft);
  }

  return (
    <GridText
      ref={textRef}
      value={draft}
      placeholder={t("common.untitled")}
      onChange={(e) => setDraft(e.target.value)}
      onFocus={onFocus}
      onFiles={onFiles}
      onBlur={save}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "s") {
          e.preventDefault();
          save();
        } else if (e.key === "Escape") {
          e.currentTarget.blur(); // saved by onBlur
        }
      }}
    />
  );
}

// How long the typing on a prompt rests before it is saved by itself.
const PROMPT_SAVE_MS = 800;

// The task's prompt.txt under its text, edited the same way: saved on blur, cmd/ctrl+s and esc, and
// cmd/ctrl+enter submits it: saved, then run as the run button does (onSubmit(), once the save is
// in; nothing while the prompt is blank), and
// by itself once the typing rests (PROMPT_SAVE_MS after the last key; onSave(task, text, true), the
// third argument saying it is such a save, which goes without a word). A blank text is not saved
// over a blank prompt (nothing was typed); over one that had a text, it deletes the file.
// `prompt` is the saved text, null for no file and undefined until the folder is read (the text is
// empty until then, and takes what is read).
// `lastPrompt` is the prompt.txt the latest run (`lastRun`, its id or its record's folder) was given,
// going or over: carried out, and the file emptied as that run began. While the prompt is blank (or
// still that text, a file from before it was emptied), the text is empty with it as its placeholder,
// greyed. Tab in the empty text takes the placeholder in as typed, to run it again.
// `submitRef` is given its submit, for the enter under the prompt (see PromptTools in the panel).
function PromptText({ task, prompt, lastPrompt, lastRun, textRef, submitRef, focus, onFocused, onFocus, onSave, onSubmit, onFiles }) {
  const ranOf = (p) => !!p?.trim() && p === lastPrompt;
  const [taken, setTaken] = useState(false); // the placeholder taken in by tab
  const ran = !taken && ranOf(prompt);
  const last = ran || (prompt !== undefined && !prompt?.trim() && lastPrompt?.trim()) ? lastPrompt : undefined; // the placeholder
  const saved = ran ? "" : prompt ?? ""; // the file as the text shows it
  const [draft, setDraft] = useState(saved);
  const sent = useRef(null); // the text last saved, until the folder is re-read with it
  const timer = useRef(null); // the save waiting for the typing to rest
  const saving = useRef(null); // the save on its way: a promise of whether it was saved

  useEffect(() => {
    const el = textRef.current;
    if (!focus || !el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    onFocused();
  }, [focus, onFocused, textRef]);

  // Take the read or reloaded text unless it was typed on since saving; a new run greys it again.
  // The answer to a save older than the last one sent is passed over: the last one's is coming.
  // So is a text that comes while a save is waiting on the typing (the periodic re-read, a run
  // ending): what is typed stays, and is written over it by the save.
  useEffect(() => {
    if (prompt === undefined) return;
    if (sent.current !== null && (prompt ?? "") !== sent.current) return;
    if (sent.current === null && timer.current !== null) return;
    // a save of one's own leaves the text as typed, also when it is the prompt that ran
    if (sent.current === null) setTaken(false);
    else if (ranOf(prompt)) setTaken(true);
    const shown = sent.current === null && ranOf(prompt) ? "" : prompt ?? "";
    setDraft((d) => (sent.current === null || d === sent.current ? shown : d));
    sent.current = null;
  }, [prompt, lastPrompt, lastRun]); // eslint-disable-line react-hooks/exhaustive-deps

  // `auto`: the save is the timer's, not asked for. Resolves to whether the text is saved (also
  // when there was nothing to save, or once a save already on its way is in).
  function save(auto = false) {
    clearTimeout(timer.current);
    timer.current = null;
    if (draft === sent.current) return saving.current || Promise.resolve(true);
    if (draft === saved) return Promise.resolve(true);
    if (!draft.trim() && !saved.trim()) return Promise.resolve(true); // nothing typed
    const text = draft.trim() ? draft : ""; // emptied: the file goes (prompt null, read as "")
    sent.current = text;
    const done = Promise.resolve(onSave(task, text, auto)).then((ok) => {
      if (ok === false && sent.current === text) sent.current = null; // not saved: to be tried again
      if (saving.current === done) saving.current = null;
      return ok !== false;
    });
    saving.current = done;
    return done;
  }

  // cmd/ctrl+enter: the prompt as typed is saved, then run; with nothing typed over the prompt
  // that ran (the placeholder), that one runs again. A blank prompt is not run.
  function submit() {
    if (!(draft.trim() || (ran && draft === ""))) return;
    save().then((ok) => ok && onSubmit());
  }
  if (submitRef) submitRef.current = submit;

  // The save as of the last render, for the timer and for leaving with one waiting.
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    if (timer.current === null) return; // nothing typed since the last save
    clearTimeout(timer.current);
    timer.current = setTimeout(() => saveRef.current(true), PROMPT_SAVE_MS);
  }, [draft]);
  useEffect(
    () => () => {
      if (timer.current !== null) saveRef.current(true);
    },
    [],
  );

  // Typed: the text, and a save once it rests.
  function type(text) {
    if (timer.current === null) timer.current = 0; // armed by the effect, once the draft is in
    setDraft(text);
  }

  return (
    <GridText
      ref={textRef}
      value={draft}
      placeholder={last}
      onChange={(e) => type(e.target.value)}
      onFocus={onFocus}
      onFiles={onFiles}
      onBlur={() => save()}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "s") {
          e.preventDefault();
          save();
        } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          submit();
        } else if (e.key === "Escape") {
          e.currentTarget.blur(); // saved by onBlur
        } else if (e.key === "Tab" && !e.shiftKey && last && draft === "") {
          e.preventDefault();
          setTaken(true);
          if (ran) setDraft(prompt); // the file has it already
          else type(last);
        }
      }}
    />
  );
}
