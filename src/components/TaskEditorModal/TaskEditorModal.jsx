import { useTranslation } from "react-i18next";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Checkbox, Modal, showToast } from "@ui";
import Attachments from "@components/Attachments";
import PathPicker from "./PathPicker";
import { BrainIcon, CodeIcon, FolderIcon, TrashIcon } from "@components/icons";
import { moveIndex, withKey } from "@utils/keys";
import { nameTask } from "@ai/api";
import PromptTools from "@ai/PromptTools";
import styles from "./editor.module.css";

const NO_FILES = [];

// While the pointer is on the brain beside a new task's prompt, and while Claude names the task: a
// dotted frame around the task's text (`target`, the textarea's ref), just outside its border, and a
// dotted wire from the brain (`from`, the button's ref) to the frame: out of the brain's right side,
// up along the frame's right side, a little way from it, and into the middle of that side (the brain
// is right under the text, so a line straight up would be a few dots). The text is what the brain
// writes into. Drawn where the two are on the screen (position: fixed, so the dialog's own clipping
// does not cut the frame), measured again as the window changes size or the dialog's body scrolls;
// nothing while `on` is false.
const AIM_GAP = 4; // how far outside the text's border the frame is
const AIM_WIRE = 6; // how far from the frame's right side the wire runs up
function Aim({ on, target, from }) {
  const [box, setBox] = useState(null); // { frame, out, up, into }: the frame and the wire's three parts, each { left, top, width?, height? }
  useLayoutEffect(() => {
    if (!on) {
      setBox(null);
      return undefined;
    }
    const measure = () => {
      const t = target.current?.getBoundingClientRect();
      const b = from.current?.getBoundingClientRect();
      if (!t || !b) return setBox(null);
      const frame = { left: t.left - AIM_GAP, top: t.top - AIM_GAP, width: t.width + 2 * AIM_GAP, height: t.height + 2 * AIM_GAP };
      const right = frame.left + frame.width;
      const x = right + AIM_WIRE; // where the wire runs up
      const y = b.top + b.height / 2; // where it leaves the brain
      const mid = frame.top + frame.height / 2; // where it enters the frame
      setBox({
        frame,
        out: { left: b.right, top: y - 1, width: Math.max(0, x - b.right) },
        up: { left: x - 1, top: mid, height: Math.max(0, y - mid) },
        into: { left: right, top: mid - 1, width: AIM_WIRE },
      });
    };
    measure();
    window.addEventListener("resize", measure);
    document.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      document.removeEventListener("scroll", measure, true);
    };
  }, [on, target, from]);
  if (!box) return null;
  return (
    <>
      <div className={styles.aimFrame} style={box.frame} aria-hidden="true" />
      <div className={styles.aimAcross} style={box.out} aria-hidden="true" />
      <div className={styles.aimUp} style={box.up} aria-hidden="true" />
      <div className={styles.aimAcross} style={box.into} aria-hidden="true" />
    </>
  );
}

// An icon button beside the title, framed as the Task panel's (`.btn`); `dot` marks it. It never
// keeps the focus, so the dialog's keys stay the dialog's.
function HeaderButton({ label, keys, dot, pressed, disabled, onClick, children }) {
  return (
    <button
      type="button"
      className="btn"
      tabIndex={-1}
      disabled={disabled}
      data-dot={dot}
      aria-pressed={pressed}
      title={withKey(label, keys)}
      aria-label={label}
      onClick={(e) => {
        e.currentTarget.blur();
        onClick();
      }}
    >
      {children}
    </button>
  );
}

// The task dialog: a task's task.txt in one text area, the way the terminal opens it in $EDITOR
// (the first line is the title), for a new task (`task` null: "New task", or with `parent` a
// subtask of that task, which the title says, followed by the work / repository of `space` it goes
// into, which can be changed to another of `spaces` (onSpaceChange(space))) and for an existing one (`task`: "Task", opened with
// space or a double click on it). `isOpen` is separate so a closed dialog keeps its last text until it reopens.
// Nothing is written until it is saved, with the button at the bottom right, which also closes the
// dialog, or cmd/ctrl+s, which leaves it open (`keep`) and executes nothing (cmd/ctrl+s again, with
// nothing typed since, closes it):
// onSave({ text, files, prompt, execute, keep }), `files` the attachments added to a new task (kept until
// then; it opens with `initialFiles` among them, the files dropped on the list to make it, and with
// `initialText` as its text, a pasted link or file read by Claude),`prompt` the Prompt area's text, or null while that is hidden (the prompt is left as it is).
// The brain beside the title shows the Prompt area under the text, the task's prompt.txt (`prompt`:
// its saved text, null for none, undefined until read). With a prompt typed there the button reads
// "Save & Execute" (`execute`): the task is saved and Claude Code runs on it; with it blank or
// hidden, "Save". The button is greyed out while the task's text is blank. For a new task the
// prompt starts shown; for an existing one as it was last left (`promptDefault`, onPromptOpen(open)
// keeps it), and shown whenever its prompt has text.
// `lastPrompt` is the prompt an existing task's latest run was given (null: none), its prompt.txt
// emptied as that run began: while the Prompt area is empty it shows there greyed, as its
// placeholder, and tab takes it in as typed, to run it again.
// A new task's button reads "Create", and "Create & Execute" with a prompt typed. A new task's text
// can be left empty when its prompt is typed: Create then has Claude Code name the task from the
// prompt first (POST /api/ai/title: a short title on the first line, a short description under it),
// and the task is created with that text (and executed). The brain at the right end of the
// prompt's head does the same at once, into the task's text (replacing what is there); while the
// pointer is on it, and while it works, a dotted frame is drawn around the task's text, just outside
// it, with a dotted line up to it from the brain: what it writes into (see Aim). Under its prompt
// are three checkboxes, what Claude does with its changes once the work is done: "Commit & Push"
// (ticked as the dialog opens), "New branch" and "Create PR", one of them or none; onSave gets it as
// `after` ("push", "branch", "pr" or null). With a prompt typed there is also "Execute", beside the button:
// onExecute({ text, prompt, after }) runs Claude Code with the prompt (the text, when there is one,
// as its context) and creates no task. It is greyed out while `noRunner` says nothing can run.
// An existing task also has, beside the title, programming (onCode(task): its repository's source
// code in VS Code; the button is grey unless `canCode`), its folder (onOpenFolder) and delete (onDelete, which
// asks first).
// Under the task's text are its files, listed while it has any (no drop zone is drawn: files are
// dropped on the text): an existing task's
// attachments (`files`, the one at `selectedRel` marked; a click on one opens it through onOpenFile,
// its × is onDeleteFile, and what is added is uploaded at once, onAddFiles(list), `uploading`
// meanwhile), a new task's the files it gets once created. Under the prompt's text, the same box for
// the files to give with the task's next run (they go into the run's record folder, .claude_<time>,
// for Claude to read): an existing task's are `promptFiles`, the Files waiting under its prompt in
// the page (onPromptFiles(list) changes them, see TaskPanel); a new task's go to onSave as
// `promptFiles`, and "Execute", which makes no task and so no record, is greyed out while it has any.
// Files dropped elsewhere on the dialog go to the prompt's when dropped on the prompt's text, else
// to the task's.
// Keys: esc in a text takes the caret out of it (a second esc closes the dialog, as Cancel does:
// what was typed is dropped), and the page's keys then work, handed over by Home through `keysRef`
// (keysRef.current(name) says whether it used the key): j / k walk the task's text, the prompt
// (when shown) and the attachments (onSelectRel(rel)), the one chosen shaded; i puts the caret
// in the text chosen (e too in a new task; on an existing one e is programming, as the button); g shows the prompt and chooses it, and hides it again; r (and cmd/ctrl+enter
// with the caret in the prompt) saves and executes, as the
// button does (or shows the task's run, `run`, through onRun(task) while one is going; not while
// `noRunner` says the task cannot run). On
// an existing task also: enter / space open the attachment chosen, d deletes it (onDeleteFile), or
// the task with none chosen, o opens the folder, and q, space or enter close the dialog while
// nothing was typed. A new task opens with the caret in its prompt (in its text when it comes with
// text, a pasted link's), an existing one with nothing chosen.
export default function TaskEditorModal({
  isOpen,
  task,
  space,
  parent,
  saving,
  keysRef,
  prompt: savedPromptText,
  lastPrompt,
  promptDefault,
  onPromptOpen,
  files = [],
  uploading,
  onAddFiles,
  promptFiles: taskPromptFiles = NO_FILES,
  onPromptFiles,
  initialFiles,
  initialText,
  spaces = [],
  onSpaceChange,
  selectedRel,
  onSelectRel,
  run,
  noRunner,
  onRun,
  onCancel,
  onSave,
  onExecute,
  onPreview,
  onOpenFile,
  onOpenFolder,
  canCode,
  onCode,
  onDelete,
  onDeleteFile,
}) {
  const { t } = useTranslation();
  // a new task's title says where it goes: its work, and repository when it has one, smaller; a
  // new task at the top of a space (not a subtask, which stays under its task) can be moved to
  // another of `spaces` there, the path underlined, a click listing them (see PathPicker)
  const pathOf = (sp) => [sp.work, sp.repository].filter(Boolean).join(" / ");
  const where = !task && space ? pathOf(space) : "";
  const heading = task ? t("panel.heading") : parent ? t("editor.newSubtask", { name: parent.title || parent.id }) : t("editor.newTask");
  const options = space && !spaces.some((sp) => pathOf(sp) === pathOf(space)) ? [space, ...spaces] : spaces;
  const canMove = !task && !parent && !!space && !!onSpaceChange && options.length > 1;
  const title = where ? (
    <>
      {heading} ·{" "}
      {canMove ? (
        <span className={styles.where}>
          <PathPicker
            value={where}
            options={options.map(pathOf)}
            onChange={(path) => {
              const next = options.find((sp) => pathOf(sp) === path);
              if (next) onSpaceChange(next);
            }}
            label={t("editor.where")}
          />
        </span>
      ) : (
        <span className={styles.where}>{where}</span>
      )}
    </>
  ) : (
    heading
  );
  const titleText = where ? `${heading} · ${where}` : heading;
  const savedText = task?.details ?? "";
  // a prompt that still is the one run (a file from before it was emptied) counts as emptied
  const savedPrompt = (task && savedPromptText !== lastPrompt && savedPromptText) || "";
  const ranPrompt = (task && lastPrompt?.trim() && lastPrompt) || undefined;
  const [text, setText] = useState("");
  const [prompt, setPrompt] = useState("");
  const [promptOpen, setPromptOpen] = useState(false);
  const [pending, setPending] = useState([]); // File objects
  const [promptPending, setPromptPending] = useState([]); // a new task's Files to give with its run
  const [after, setAfter] = useState("push"); // a new task's: what Claude does with its changes after the work
  const [section, setSection] = useState(null); // the text the caret is in, or was last, or j / k chose: "task" or "prompt"; null: none yet
  const [generating, setGenerating] = useState(false); // Claude is naming the new task from its prompt
  const [aim, setAim] = useState(false); // the pointer is on the brain beside the prompt: the task's text is its target
  const base = useRef({ text: "", prompt: "" }); // the texts as saved, to tell what was typed
  const textRef = useRef(null);
  const promptRef = useRef(null);
  const brainRef = useRef(null); // the brain beside the prompt, where the Aim's line starts
  const keySaved = useRef(false); // saved with cmd/ctrl+s since the dialog opened (a new task's create too)
  const taskKey = task?.key ?? null;

  // Opened (or for another task): the saved texts, nothing chosen, and for a new task the prompt
  // shown and the caret in it (in its text when it came with text).
  useEffect(() => {
    if (!isOpen) return;
    base.current = { text: savedText, prompt: savedPrompt };
    setText(taskKey ? savedText : initialText || savedText);
    setPrompt(savedPrompt);
    setPending(taskKey ? [] : initialFiles || []);
    setPromptPending([]);
    setAfter("push");
    setPromptOpen(taskKey ? !!promptDefault : true);
    setGenerating(false);
    setAim(false);
    const start = taskKey ? null : initialText ? "task" : "prompt";
    setSection(start);
    if (start) focusText(start);
  }, [isOpen, taskKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!isOpen) keySaved.current = false;
  }, [isOpen]);

  // An existing task whose prompt.txt has text opens with the prompt shown, once it is read (once
  // per opening: g hides it again; not kept as the default, see promptDefault).
  const autoShown = useRef(false);
  useEffect(() => {
    autoShown.current = false;
  }, [isOpen, taskKey]);
  useEffect(() => {
    if (!isOpen || !taskKey || autoShown.current || !savedPrompt.trim()) return;
    autoShown.current = true;
    setPromptOpen(true);
  }, [isOpen, taskKey, savedPrompt]);

  // A saved text read later (the prompt, once the folder is read; a reload) is taken unless it was typed on.
  useEffect(() => {
    const old = base.current.text;
    base.current.text = savedText;
    setText((cur) => (cur === old ? savedText : cur));
  }, [savedText]);
  useEffect(() => {
    const old = base.current.prompt;
    base.current.prompt = savedPrompt;
    setPrompt((cur) => (cur === old ? savedPrompt : cur));
  }, [savedPrompt]);

  const dirty = text !== savedText || (promptOpen && prompt !== savedPrompt && prompt !== savedPromptText) || pending.length > 0;
  // the files to give with the next run: the page's for an existing task, the dialog's own for a new one
  const givenFiles = task ? taskPromptFiles : promptPending;
  const setGivenFiles = (list) => (task ? onPromptFiles?.(list) : setPromptPending(list));
  const addGiven = (list) => setGivenFiles([...givenFiles, ...list]);
  const addFiles = (list) => (task ? onAddFiles?.(list) : setPending((p) => [...p, ...list]));
  const execute = promptOpen && !!prompt.trim(); // a blank prompt is not executed
  const canName = !task && execute; // a new task with a prompt can be named from it
  const blocked = !text.trim() && !canName; // nothing to save, and nothing to name it from
  const busy = saving || generating;
  const going = !!run && (run.status === "running" || run.status === "queued");
  const chosen = selectedRel ? null : section === "prompt" && !promptOpen ? "task" : section;

  const focusText = (area) => setTimeout(() => (area === "prompt" ? promptRef : textRef).current?.focus());
  const choose = (area) => {
    setSection(area);
    onSelectRel?.(null);
  };

  // The prompt is chosen when it is shown, not edited (e / i put the caret in it), unless the
  // caret is in the task's text, which keeps it; hidden, the caret is back in a new task's text.
  function showPrompt(open) {
    setPromptOpen(open);
    if (task) onPromptOpen?.(open);
    if (open) {
      if (document.activeElement !== textRef.current) choose("prompt");
    } else {
      setSection((s) => (s === "prompt" ? "task" : s));
      if (!task) focusText("task");
    }
  }

  // The new task named by Claude from its prompt, into its text: resolves to the text, or null when
  // it could not be (said in a toast), or the dialog was closed meanwhile.
  const generation = useRef(0);
  async function generate() {
    if (!canName || generating) return null;
    const id = ++generation.current;
    setGenerating(true);
    try {
      const { text: made } = await nameTask(prompt, text);
      if (id !== generation.current) return null;
      setText(made);
      return made;
    } catch (e) {
      if (id === generation.current) showToast(e.message, 5000, "bottom", "error");
      return null;
    } finally {
      if (id === generation.current) setGenerating(false);
    }
  }
  useEffect(() => {
    if (!isOpen) generation.current++; // closed while naming: what comes of it is dropped
  }, [isOpen]);

  async function submit(e, keep = false) {
    e?.preventDefault();
    if (busy || blocked) return;
    // a new task with its text left empty is named from its prompt first
    let made = text;
    if (!text.trim()) {
      made = await generate();
      if (made === null) return;
    }
    if (keep) keySaved.current = true;
    onSave({ text: made, files: pending, prompt: promptOpen ? prompt : null, execute: execute && !keep, keep, ...(task ? {} : { after, promptFiles: promptOpen ? promptPending : [] }) });
  }
  // A new task's Execute: the prompt runs, and no task is created.
  function executeOnly() {
    if (busy || !execute || noRunner || promptPending.length) return;
    onExecute({ text, prompt, after });
  }
  // The task's run going is shown; otherwise it is saved and executed.
  function runNow() {
    if (going) onRun(task);
    else if (execute && !noRunner) submit();
  }

  // esc: out of the text first, then (nothing being typed in) the dialog closes
  function onEscape() {
    const el = document.activeElement;
    if (el === textRef.current || el === promptRef.current) el.blur();
    else onCancel();
  }

  // cmd/ctrl+s saves wherever the caret is, in a text or out of it, and the dialog stays open; once
  // saved so, with nothing typed since (or the save failed: still dirty), it closes the dialog.
  const submitRef = useRef(submit);
  submitRef.current = (e, keep) => (keep && keySaved.current && !dirty ? onCancel() : submit(e, keep));
  useEffect(() => {
    if (!isOpen) return undefined;
    const onKey = (e) => {
      if (e.defaultPrevented || !(e.metaKey || e.ctrlKey) || e.altKey || e.key.toLowerCase() !== "s") return;
      e.preventDefault();
      submitRef.current(null, true);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [isOpen]);

  // Files dropped anywhere on the dialog (its texts too) are added as a drop on a files area would:
  // on the prompt's text, to the files given with the run; elsewhere, to the task's. A new task's
  // also takes files pasted (copied in the Finder, or a screenshot), the caret in a text or not, the
  // same way; text pasted or dragged goes in as usual. A files area's own drop stops there and does
  // not reach here (it would add the files twice).
  // While files are dragged over the dialog, the text they would be dropped on is framed (`over`).
  const [over, setOver] = useState(null); // null, "task" or "prompt"
  const dropped = useRef(null);
  dropped.current = (list, target) => (target && target === promptRef.current ? addGiven(list) : addFiles(list));
  useEffect(() => {
    if (!isOpen) return undefined;
    const add = (files, target) => {
      const list = Array.from(files || []);
      if (list.length) dropped.current(list, target);
      return list.length > 0;
    };
    const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes("Files");
    const onPaste = (e) => {
      if (task) return;
      if (add(e.clipboardData?.files, document.activeElement)) e.preventDefault(); // not the file's name as text too
    };
    const onDragOver = (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault(); // else the browser opens the file in place of the page
      setOver(e.target === promptRef.current ? "prompt" : "task");
    };
    // out of the window, or dropped (on a file list too, whose drop does not get further): no more
    const onDragLeave = (e) => {
      if (!e.relatedTarget) setOver(null);
    };
    const onDropped = () => setOver(null);
    const onDrop = (e) => {
      // a drop taken already (the tree's or the list's, which opened this dialog with the files,
      // the dialog showing before the event got here) is not added again
      if (e.defaultPrevented || !hasFiles(e)) return;
      e.preventDefault();
      add(e.dataTransfer.files, e.target);
    };
    document.addEventListener("paste", onPaste);
    document.addEventListener("dragover", onDragOver);
    document.addEventListener("dragleave", onDragLeave);
    document.addEventListener("drop", onDropped, true);
    document.addEventListener("drop", onDrop);
    return () => {
      setOver(null);
      document.removeEventListener("paste", onPaste);
      document.removeEventListener("dragover", onDragOver);
      document.removeEventListener("dragleave", onDragLeave);
      document.removeEventListener("drop", onDropped, true);
      document.removeEventListener("drop", onDrop);
    };
  }, [isOpen, task]);

  // The page's keys, with the caret in no text (see above).
  const keys = (key) => {
    const name = key.length === 1 ? key.toLowerCase() : key;
    const rows = ["task", ...files.map((f) => f.rel), ...(promptOpen ? ["prompt"] : [])];
    const file = files.find((f) => f.rel === selectedRel) || null;
    const move = moveIndex(name, file ? rows.indexOf(file.rel) : rows.indexOf(chosen), rows.length);
    if (move !== null) {
      const row = rows[move];
      if (row === "task" || row === "prompt") choose(row);
      else onSelectRel?.(row);
      return true;
    }
    if (name === "e" && task) {
      onCode(task);
      return true;
    }
    if (name === "e" || name === "i") {
      focusText(chosen || "task");
      return true;
    }
    if (name === "g") {
      showPrompt(!promptOpen); // shown and chosen; again, hidden
      return true;
    }
    if (name === "r") {
      runNow();
      return true;
    }
    if (!task) return false;
    if (name === "d") {
      // the chosen attachment, else the task itself (not on the prompt, which is not deleted); each asks first
      if (file) onDeleteFile(file);
      else if (chosen !== "prompt") onDelete(task);
      return true;
    }
    if (name === "o") {
      onOpenFolder(task);
      return true;
    }
    if (!["q", "enter", "space"].includes(name)) return false;
    if (name !== "q" && file) onOpenFile(file);
    else if (!dirty) onCancel(); // what was typed is not dropped by a stray key
    return true;
  };
  useEffect(() => {
    if (!keysRef) return;
    keysRef.current = isOpen ? keys : null;
  });

  const saveLabel = t(task ? (execute ? "editor.saveExecute" : "editor.save") : execute ? "editor.createExecute" : "editor.create");
  const brainLabel = t(promptOpen ? "panel.hidePrompt" : "panel.showPrompt");
  const actions = (
    <div className={styles.headerButtons}>
      {task && (
        <HeaderButton label={t("tree.programming")} keys="e" disabled={!canCode} onClick={() => onCode(task)}>
          <CodeIcon />
        </HeaderButton>
      )}
      {task && (
        <HeaderButton label={t("tree.openFolder")} keys="o" onClick={() => onOpenFolder(task)}>
          <FolderIcon />
        </HeaderButton>
      )}
      <HeaderButton label={brainLabel} keys="g" dot={!!prompt.trim()} pressed={promptOpen} onClick={() => showPrompt(!promptOpen)}>
        <BrainIcon />
      </HeaderButton>
      {task && (
        <HeaderButton label={t("delete.title")} keys="d" onClick={() => onDelete(task)}>
          <TrashIcon />
        </HeaderButton>
      )}
    </div>
  );

  return (
    <Modal isOpen={isOpen} onClose={onCancel} onEscape={onEscape} title={title} titleActions={actions} closeOnOverlay={!!task && !dirty} className={styles.modal} tight>
      <form className={styles.form} onSubmit={submit}>
        <textarea
          ref={textRef}
          className={styles.text}
          value={text}
          placeholder={task ? t("common.untitled") : generating ? t("editor.generating") : undefined}
          readOnly={generating}
          data-selected={chosen === "task"}
          data-over={over === "task"}
          onFocus={() => choose("task")}
          onChange={(e) => setText(e.target.value)}
          aria-label={titleText}
        />
        {/* the task's files: an existing task's attachments, a new one's those it gets once created */}
        <Attachments
          className={styles.files}
          bare
          space={task ? task.space : space}
          files={task ? files : NO_FILES}
          pending={task ? NO_FILES : pending}
          busy={!!task && uploading}
          selectedRel={selectedRel}
          onAdd={addFiles}
          onRemove={onDeleteFile}
          onRemovePending={(i) => setPending((p) => p.filter((_, j) => j !== i))}
          onPreview={task ? onOpenFile : onPreview}
        />

        {promptOpen && (
          <>
            {/* the prompt's head, as the panel's divider: its name, and for a new task the brain that
                names it from the prompt, at the right end */}
            <div className={styles.promptHead}>
              <span>{t("panel.prompt")}</span>
              {!task && (
                <button
                  ref={brainRef}
                  type="button"
                  className={`btn ${styles.generate}`}
                  tabIndex={-1}
                  disabled={busy || !execute}
                  aria-busy={generating}
                  aria-label={t("editor.generate")}
                  onMouseEnter={() => setAim(true)}
                  onMouseLeave={() => setAim(false)}
                  onClick={(e) => {
                    e.currentTarget.blur();
                    generate();
                  }}
                >
                  <BrainIcon />
                </button>
              )}
            </div>
            <textarea
              ref={promptRef}
              className={styles.text}
              value={prompt}
              placeholder={ranPrompt}
              data-selected={chosen === "prompt"}
              data-over={over === "prompt" && promptOpen}
              onFocus={() => choose("prompt")}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Tab" && !e.shiftKey && !prompt && ranPrompt) {
                  e.preventDefault();
                  setPrompt(ranPrompt);
                  return;
                }
                // cmd/ctrl+enter in the prompt: saved and executed, as r out of the text
                if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing) return;
                e.preventDefault();
                runNow();
              }}
              aria-label={t("panel.prompt")}
            />
            {/* the files to give with the task's next run */}
            <Attachments
              className={styles.files}
              space={task ? task.space : space}
              bare
              files={NO_FILES}
              pending={givenFiles}
              onAdd={addGiven}
              onRemovePending={(i) => setGivenFiles(givenFiles.filter((_, j) => j !== i))}
              onPreview={onPreview}
            />
            {/* a new task's: what to do with the changes after the work, one of the three or none; at
                the right end the model and enter, which saves and executes as cmd/ctrl+enter does
                (see PromptTools) */}
            <div className={styles.after}>
              {!task && (
                <>
                  <Checkbox checked={after === "push"} onChange={(on) => setAfter(on ? "push" : null)}>
                    {t("ai.afterPush")}
                  </Checkbox>
                  <Checkbox checked={after === "branch"} onChange={(on) => setAfter(on ? "branch" : null)}>
                    {t("ai.afterBranch")}
                  </Checkbox>
                  <Checkbox checked={after === "pr"} onChange={(on) => setAfter(on ? "pr" : null)}>
                    {t("ai.afterPr")}
                  </Checkbox>
                </>
              )}
              <PromptTools disabled={!going && (busy || !execute || !!noRunner)} onSubmit={runNow} />
            </div>
          </>
        )}

        {/* the dotted frame around the task's text, and the line to it from the brain */}
        <Aim on={!task && promptOpen && (aim || generating)} target={textRef} from={brainRef} />

        <div className={styles.actions}>
          <span className={`muted ${styles.hint}`}>{t("editor.saveHint")}</span>
          <button type="button" className="btn lg" onClick={onCancel} disabled={saving}>
            {t("common.cancel")}
          </button>
          {!task && execute && (
            <button type="button" className="btn lg" onClick={executeOnly} disabled={busy || !!noRunner || promptPending.length > 0} title={noRunner || t(promptPending.length ? "editor.executeNoFiles" : "editor.executeTip")}>
              {t("editor.execute")}
            </button>
          )}
          <button type="submit" className="btn lg primary" disabled={busy || blocked} title={saveLabel}>
            {saving ? t("editor.saving") : generating ? t("editor.generating") : saveLabel}
          </button>
        </div>
      </form>
    </Modal>
  );
}
