import { useTranslation } from "react-i18next";
import { forwardRef, useEffect, useRef, useState } from "react";
import { Modal, ScrollArea, scrollWith } from "@ui";
import FilePreviewModal from "@components/FilePreviewModal";
import { PlayIcon, StopIcon } from "@components/icons";
import { formatDateTime } from "@utils/task";
import * as api from "../api";
import { duration } from "../duration";
import { isGoing } from "../useRuns";
import Continue from "../Continue";
import styles from "./run.module.css";

// The run of Claude Code on a task, in a dialog sized as the task preview's: opened by the run button
// beside the task's prompt, for `task` (null: closed), it shows the task's run (`run`, null while
// the run is being started; see useRuns) as it goes. With `folder`, it shows instead that record of
// the task's past runs (`saved`, the records as useTaskFiles lists them), picked from the list under
// the prompt, whatever run is going: read here, transcript and all, through api.getSavedRun, and shown
// with when it was; while the server still has the record's run (`runs`, every run it has by id, see
// useRuns: those of the last two days), that run is shown in the record's place, live, so it can be
// gone on with. The header says "Claude: <task>" with the run's state (starting, running, waiting
// for an answer, done...) at its right end, followed by the machine the run is on when it is another
// (`run.machine`: a task pushed from there runs there, and is queued until that machine starts it),
// and carries, at its left as the preview's buttons, the stop button while the run goes (onStop(run)),
// greyed out, as the panel's run button, once it is over or for a record (a new run starts from the
// panel's run button; a record is removed from the list under the prompt). The body is a box: at its
// top, as the Machine runs dialog's right side has, a row for the run shown, the folder it works in
// (its `cwd`; nothing while the run is not yet known: starting, or an old record without it). Under
// it the transcript,
// followed as it grows: Claude's text, the tools it calls (a click shows the output), and what it asks,
// answered right there: a permission, with allow / deny, or a question, with its options and a line
// for an answer of one's own (onAnswer(run, body), body { decision } or { answers }). The transcript
// has the app's own scrollbar at its right edge (ScrollArea, always there), as the Machine runs
// dialog's right side has, and a wheel turned anywhere over the box scrolls it. It begins with the
// run itself, as `❯ <the task's title>`: a click on that line shows under it, in grey, the command
// line Claude Code was started with (the run's `command`: the binary's path and its arguments), a
// click again hides it. What the run was gone on with is a line of the same kind, which opens on the
// command line of its own turn (the session resumed). At the bottom of the box, under the transcript and staying there as it scrolls, for a run
// the server has (not for a record whose run is gone), a box to go on with its conversation, as the
// Machine runs dialog has (see ../Continue; onContinue(run, text, files, after), resolving to whether
// it was taken; `files` the Files dropped on the box, `after` what its checkboxes say Claude does
// with the changes), there while the run goes too: sent then, the message waits, its line saying so,
// and is the next turn once this one is done. Closing the
// dialog (esc, ×, onClose) leaves the run going. The files given with the run, and with each message
// it was gone on with, are named under their ❯ line; a click on one opens it (onPreview(file), file
// { name, rel } in the task's folder: the run's record, a turn's folder in it; shown while `file` is
// set, onPreview(null) closes it), once the run has its record folder here.
export default function RunModal({ task, run, runs, saved, folder, file, onPreview, onClose, onStop, onAnswer, onContinue }) {
  const { t } = useTranslation();

  // The record to show: the one picked, while the task still has it. Read when it changes.
  const wanted = folder && saved?.some((s) => s.folder === folder) ? folder : null;
  const [record, setRecord] = useState(null);
  useEffect(() => {
    setRecord(null);
    if (!task || !wanted) return undefined;
    let stale = false;
    api.getSavedRun(task.space, task.rel, wanted).then(
      (d) => {
        if (!stale) setRecord(d.run);
      },
      () => {},
    );
    return () => {
      stale = true;
    };
  }, [task?.key, wanted]); // eslint-disable-line react-hooks/exhaustive-deps

  // The run the dialog is about, as the server has it: the task's run, or the record's while it is
  // still kept (the record itself otherwise). What it shows is that, live.
  const live = wanted ? (record && runs?.[record.id]) || null : run;
  const shown = wanted ? live || record : run;
  const queued = shown?.status === "queued";
  const running = shown?.status === "running" || queued;
  const state = !shown
    ? t(wanted ? "common.loading" : "ai.starting")
    : queued
      ? t("ai.queued", { machine: shown.machine })
      : shown.pending
        ? t("ai.waiting")
        : running
          ? t("ai.running")
          : shown.status === "done"
            ? t("ai.done", { time: duration(shown.endedAt - shown.startedAt) })
            : shown.status === "stopped"
              ? t("ai.stopped")
              : t("ai.failed");
  // A file given with the run, or with a message (`item.folder`: the turn's folder in the record's),
  // opened from its name: where it is in the task folder. Only once the run's record folder is here
  // (a record's is; a run's once it has written it, which is from the start when files were given).
  // The folder: the record picked, the one the run says, else the one of the task's records that is
  // this run's (a run over before the server told its folder).
  const recordFolder = wanted || shown?.folder || (saved || []).find((s) => s.id === shown?.id)?.folder || "";
  const openFile = task && recordFolder ? (item, name) => onPreview({ name, rel: [task.rel, recordFolder, item.folder, name].filter(Boolean).join("/") }) : undefined;
  // The names of the files given with the run: as the run says, else as its record lists them (the
  // files in its folder besides the task's own, for a record from before the run said).
  const OWN = ["task.txt", "prompt.txt"];
  const given = shown?.given || (Array.isArray(record?.files) ? record.files.filter((n) => !OWN.includes(n)) : []);
  const where = shown?.machine && !queued ? ` · ${shown.machine}` : "";
  const when = record ? ` · ${formatDateTime(record.startedAt)}` : "";
  // The head's row: the folder the run works in.
  const cwd = shown?.cwd || "";
  const listRef = useRef(null); // the transcript's scrolling element, for a wheel over the head
  // The box to go on with the run is there for a run the server has, going or over with a session.
  const continued = !!live && !!onContinue && (isGoing(live) || !!live.sessionId);

  const button = (label, icon, onClick, disabled = false) => (
    <button
      type="button"
      className="btn"
      tabIndex={-1}
      disabled={disabled}
      onClick={(e) => {
        e.currentTarget.blur();
        onClick();
      }}
      title={label}
      aria-label={label}
    >
      {icon}
    </button>
  );
  const actions = (
    <div className={styles.headerButtons}>
      {running ? button(t("ai.stop"), <StopIcon />, () => onStop(live)) : button(t("ai.run"), <PlayIcon />, () => {}, true)}
    </div>
  );
  const stateTag = (
    <span className={`muted ${styles.state}`} data-pending={!!shown?.pending} title={shown?.error || ""}>
      {state}
      {where}
      {when}
    </span>
  );

  return (
    <>
      <Modal isOpen={!!task} onClose={onClose} title={task ? t("ai.titleOf", { title: task.title }) : ""} className={styles.modal} titleActions={actions} headerActions={stateTag} tight>
        <div className={styles.body}>
          <div className={styles.box}>
            {cwd && (
              <div className={styles.head} onWheel={(e) => scrollWith(listRef.current, e)}>
                <span className={styles.cwd} title={cwd}>
                  {cwd}
                </span>
              </div>
            )}
            <Transcript ref={listRef} run={shown} given={given} loading={!!wanted && !record} onAnswer={(body) => onAnswer(live, body)} onFile={openFile} />
            {continued && (
              <div className={styles.foot}>
                <Continue
                  after={live.after || null}
                  onSend={(text, files, after) => {
                    const el = listRef.current;
                    if (el) el.scrollTop = el.scrollHeight; // what comes of it is followed
                    return onContinue(live, text, files, after);
                  }}
                />
              </div>
            )}
          </div>
        </div>
      </Modal>
      {/* after the dialog, so it stacks in front of it; read only: a record's copies are what Claude
          was given, and the task's own are edited in its panel */}
      <FilePreviewModal space={task?.space} file={task ? file : null} onClose={() => onPreview(null)} />
    </>
  );
}

// What a run's transcript is made of, one after the other, with no box of its own: Claude's text,
// the tools it calls, what it asks (answered right there: onAnswer(body)) and how it ended, then,
// while the run goes, what Claude is at. Here in the transcript's box; in the Machines dialog under
// the run's line (see MachinesModal). `loading`: a record is being read, nothing to say yet. With
// onFile(item, name), the files named under a message are opened by a click (see UserItem).
export function RunItems({ run, loading = false, onAnswer, onFile }) {
  return (
    <>
      {(run?.items || []).map((item, i) => (
        <Item key={i} item={item} pending={run.pending?.i === i} billed={run.billed} command={run.command || ""} onAnswer={onAnswer} onFile={onFile} />
      ))}
      {!loading && (!run || ((run.status === "running" || run.status === "queued") && !run.pending)) && <Working run={run} />}
    </>
  );
}

// The transcript, with the app's scrollbar at its right, scrolled to its end as it grows until it is
// scrolled up: a wheel up lets go of the end at once (a small one too: with the content growing many
// times a second, a scroll position within a few pixels of the end would be snapped back before the
// next wheel tick), and scrolling to the end again follows it again (the ref is its scrolling
// element). It begins with the run itself, under the task's title, whose line opens on the command
// line it was started with (the run's `command`), with the files given with the run (`given`, their
// names) under it. `loading`: a record is being read, nothing to say yet. onFile: see RunItems.
const Transcript = forwardRef(function Transcript({ run, given = [], loading, onAnswer, onFile }, ref) {
  const listRef = useRef(null);
  const follow = useRef(true);
  const items = run?.items;
  useEffect(() => {
    const el = listRef.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [items]);
  const setRef = (el) => {
    listRef.current = el;
    if (typeof ref === "function") ref(el);
    else if (ref) ref.current = el;
  };
  return (
    <ScrollArea
      ref={setRef}
      always
      className={styles.list}
      contentClassName={styles.listBody}
      onWheel={(e) => {
        if (e.deltaY < 0) follow.current = false; // the reader goes up: the end is let go of at once, however little
      }}
      onScroll={(e) => {
        const el = e.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 2; // at the end again: followed again
      }}
    >
      {run && (run.command || run.input) && <UserItem item={{ text: run.task?.title || String(run.input || "").split(/\r?\n/)[0], command: run.command || "", files: given }} onFile={onFile} />}
      <RunItems run={run} loading={loading} onAnswer={onAnswer} onFile={onFile} />
    </ScrollArea>
  );
});

// The glyphs of the spinner, turned through one after another (as Claude Code's own does).
const GLYPHS = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];
const GLYPH_MS = 120;

// What Claude is at while the run goes, under the transcript: a glyph that turns, the tool being
// used (the last one not done) or "thinking", dots that pulse one after the other, and how long the
// run has been going. Still when the reader asked for less motion.
function Working({ run }) {
  const { t } = useTranslation();
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return undefined;
    const id = setInterval(() => setTick((n) => n + 1), GLYPH_MS);
    return () => clearInterval(id);
  }, []);
  const items = run?.items || [];
  const tool = [...items].reverse().find((it) => it.type === "tool" && !it.done);
  const what = !run ? t("ai.starting") : run.status === "queued" ? t("ai.queued", { machine: run.machine }) : tool ? t("ai.using", { tool: tool.name }) : t("ai.thinking");
  return (
    <div className={`muted ${styles.working}`}>
      <span className={styles.glyph} aria-hidden="true">
        {GLYPHS[tick % GLYPHS.length]}
      </span>
      <span>
        {what}
        <span className={styles.dots} aria-hidden="true">
          <i>.</i>
          <i>.</i>
          <i>.</i>
        </span>
      </span>
      {run && <span className={styles.elapsed}>{duration(Date.now() - run.startedAt)}</span>}
    </div>
  );
}

function Item({ item, pending, billed, command, onAnswer, onFile }) {
  switch (item.type) {
    case "text":
      return <div className={styles.text}>{item.text}</div>;
    case "user": // what the run was gone on with, typed under its transcript, and the files given with it
      return <UserItem item={item} command={command} onFile={onFile} />;
    case "tool":
      return <ToolItem item={item} />;
    case "permission":
      return <PermissionItem item={item} pending={pending} onAnswer={onAnswer} />;
    case "question":
      return <QuestionItem item={item} pending={pending} onAnswer={onAnswer} />;
    case "result":
      return <ResultItem item={item} billed={billed} />;
    case "error":
      return <div className={styles.error}>{item.message}</div>;
    default:
      return null;
  }
}

// The run itself (under the task's title) or a message the run was gone on with, as `❯ <text>`, in
// bold, with the files given with it named under it, each a link that opens it when onFile(item,
// name) is given; while the message waits for the turn going to end
// (`queued`), or was dropped as the run stopped or failed (`cancelled`), the line says so, greyed. A
// click on the line shows under it, in grey, the command line Claude Code was started with for it:
// the item's own (`item.command`: the run's for its first line, a turn's for a message, the session
// resumed), else the run's (`command`: a message from before the turns kept theirs, or one whose
// turn has not started yet), else the whole text Claude gets as the message (`input`); a click again
// hides it.
export function UserItem({ item, command = "", onFile }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const note = item.queued ? t("ai.queuedMessage") : item.cancelled ? t("ai.cancelled") : "";
  const line = item.command || command;
  const detail = line || item.input || "";
  const tip = line ? (open ? "ai.hideCommand" : "ai.showCommand") : open ? "ai.hideInput" : "ai.showInput";
  return (
    <div className={styles.user} data-waiting={!!item.queued || !!item.cancelled}>
      <button
        type="button"
        className={styles.userHead}
        tabIndex={-1}
        disabled={!detail}
        title={detail ? t(tip) : undefined}
        onClick={(e) => {
          e.currentTarget.blur();
          setOpen((o) => !o);
        }}
      >
        {`❯ ${item.text}`}
        {note && <span className={styles.userNote}>{` · ${note}`}</span>}
      </button>
      {(item.files || []).length > 0 && (
        <div className={styles.userFiles}>
          {item.files.map((name) =>
            onFile ? (
              <button
                key={name}
                type="button"
                className={styles.userFile}
                tabIndex={-1}
                onClick={(e) => {
                  e.currentTarget.blur(); // a focused button would keep space and q from the page
                  onFile(item, name);
                }}
              >
                {name}
              </button>
            ) : (
              <span key={name}>{name}</span>
            ),
          )}
        </div>
      )}
      {open && detail && <pre className={styles.userInput}>{detail}</pre>}
    </div>
  );
}

// A tool call: its name and what it is about on one line, with a mark for how it went; a click
// unfolds the whole line and the tool's output.
function ToolItem({ item }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const mark = !item.done ? "..." : item.isError ? "✗" : "✓";
  return (
    <div className={styles.tool} data-error={!!item.isError} data-open={open}>
      <button
        type="button"
        className={styles.toolHead}
        tabIndex={-1}
        onClick={(e) => {
          e.currentTarget.blur();
          setOpen((o) => !o);
        }}
        title={t(open ? "ai.hideOutput" : "ai.showOutput")}
      >
        <span className={styles.toolMark}>{mark}</span>
        <span className={styles.toolName}>{item.name}</span>
        <span className={styles.toolSummary}>{item.summary}</span>
      </button>
      {open && item.done && <pre className={styles.toolResult} data-links>{item.result || t("ai.noOutput")}</pre>}
    </div>
  );
}

// A permission Claude asks for a tool: what it wants to do, allow and deny while it waits, then how
// it was answered.
function PermissionItem({ item, pending, onAnswer }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const answer = async (decision) => {
    setBusy(true);
    try {
      await onAnswer({ decision });
    } finally {
      setBusy(false);
    }
  };
  const outcome = item.cancelled ? t("ai.cancelled") : item.decision === "allow" ? t("ai.allowed") : item.decision === "deny" ? t("ai.denied") : "";
  return (
    <div className={styles.ask} data-open={pending}>
      <div className={styles.askTitle}>{t("ai.permission", { tool: item.toolName })}</div>
      {item.summary && <pre className={styles.askBody} data-links>{item.summary}</pre>}
      {item.reason && <div className={`muted ${styles.askNote}`}>{item.reason}</div>}
      {pending ? (
        <div className={styles.askActions}>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={(e) => {
              e.currentTarget.blur();
              answer("deny");
            }}
          >
            {t("ai.deny")}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy}
            onClick={(e) => {
              e.currentTarget.blur();
              answer("allow");
            }}
          >
            {t("ai.allow")}
          </button>
        </div>
      ) : (
        outcome && <div className={`muted ${styles.askNote}`}>{outcome}</div>
      )}
    </div>
  );
}

// A question of Claude's own (AskUserQuestion): each question with its options, one to pick (or
// several, when it says so) or an answer typed instead; then the answers given.
function QuestionItem({ item, pending, onAnswer }) {
  const { t } = useTranslation();
  const [picked, setPicked] = useState({}); // question -> the label picked (a list when several may be)
  const [typed, setTyped] = useState({}); // question -> an answer of one's own
  const [busy, setBusy] = useState(false);
  const questions = item.questions || [];

  const answerOf = (q) => {
    const own = (typed[q.question] || "").trim();
    const p = picked[q.question];
    if (q.multiSelect) return [...(p || []), ...(own ? [own] : [])].join(", ");
    return own || p || "";
  };
  const ready = questions.length > 0 && questions.every((q) => answerOf(q));

  const toggle = (q, label) =>
    setPicked((prev) => {
      if (!q.multiSelect) return { ...prev, [q.question]: label };
      const cur = prev[q.question] || [];
      return { ...prev, [q.question]: cur.includes(label) ? cur.filter((l) => l !== label) : [...cur, label] };
    });

  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    try {
      await onAnswer({ answers: Object.fromEntries(questions.map((q) => [q.question, answerOf(q)])) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.ask} data-open={pending}>
      {questions.map((q) => (
        <div key={q.question} className={styles.question}>
          <div className={styles.askTitle}>
            {q.header && <span className={`tag ${styles.header}`}>{q.header}</span>}
            {q.question}
          </div>
          {pending ? (
            <>
              <div className={styles.options}>
                {(q.options || []).map((o) => {
                  const on = q.multiSelect ? (picked[q.question] || []).includes(o.label) : picked[q.question] === o.label;
                  return (
                    <label key={o.label} className={styles.option}>
                      <input type={q.multiSelect ? "checkbox" : "radio"} name={q.question} checked={on} onChange={() => toggle(q, o.label)} />
                      <span className={styles.optionText}>
                        {o.label}
                        {o.description && <span className={`muted ${styles.optionDesc}`}>{o.description}</span>}
                      </span>
                    </label>
                  );
                })}
              </div>
              <input
                className={`input ${styles.other}`}
                placeholder={t("ai.other")}
                value={typed[q.question] || ""}
                onChange={(e) => setTyped((prev) => ({ ...prev, [q.question]: e.target.value }))}
                onKeyDown={(e) => {
                  if (e.key === "Enter") submit();
                }}
              />
            </>
          ) : (
            <div className={`muted ${styles.askNote}`}>{item.cancelled ? t("ai.cancelled") : item.answers?.[q.question] || ""}</div>
          )}
        </div>
      ))}
      {pending && (
        <div className={styles.askActions}>
          <button
            type="button"
            className="btn primary"
            disabled={!ready || busy}
            onClick={(e) => {
              e.currentTarget.blur();
              submit();
            }}
          >
            {t("ai.submit")}
          </button>
        </div>
      )}
    </div>
  );
}

// How the run ended: its time and turns, or what went wrong. The cost only when it is one (`billed`:
// Claude Code used with an API key); with a claude.ai login the figure is an estimate nobody pays,
// so it is left out, as the terminal leaves it out.
function ResultItem({ item, billed }) {
  const { t } = useTranslation();
  if (item.isError) return <div className={styles.error}>{item.text || item.subtype}</div>;
  const parts = [duration(item.durationMs)];
  if (typeof item.turns === "number") parts.push(t("ai.turns", { count: item.turns }));
  if (billed && typeof item.costUsd === "number") parts.push(`$${item.costUsd.toFixed(2)}`);
  return <div className={`muted ${styles.result}`}>{parts.join(" · ")}</div>;
}
