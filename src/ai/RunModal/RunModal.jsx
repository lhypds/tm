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
// top, as the Machine runs dialog's right side has, two rows for the run shown, the folder it works in
// (its `cwd`) and under it the command line Claude Code was started with (its `command`: the binary's
// path and its arguments, cut to the row's width until clicked, then whole, on as many lines as it
// takes); nothing while the run is not yet known (starting, or an old record without them). Under
// them the transcript,
// followed as it grows: Claude's text, the tools it calls (a click shows the output), and what it asks,
// answered right there: a permission, with allow / deny, or a question, with its options and a line
// for an answer of one's own (onAnswer(run, body), body { decision } or { answers }). The transcript
// has the app's own scrollbar at its right edge (ScrollArea, always there), as the Machine runs
// dialog's right side has, and a wheel turned anywhere over the box scrolls it. It begins with the
// prompt Claude was given, as `❯ <the task's title>`, and has what the run was gone on with the same
// way; a click on one of those lines shows under it, in grey, the whole text Claude got (the task's
// text, its files and what to do after; a message, its files and what to do after), a click again
// hides it. At the bottom of the box, under the transcript and staying there as it scrolls, for a run
// the server has (not for a record whose run is gone), a box to go on with its conversation, as the
// Machine runs dialog has (see ../Continue; onContinue(run, text, files, after), resolving to whether
// it was taken; `files` the Files dropped on the box, `after` what its checkboxes say Claude does
// with the changes), there while the run goes too: sent then, the message waits, its line saying so,
// and is the next turn once this one is done. Closing the
// dialog (esc, ×, onClose) leaves the run going. Under the transcript, "Prompts": the task.txt and
// prompt.txt Claude was given, a click previewing one (onPreview(file); shown while `file` is set,
// onPreview(null) closes it) as they were: for a record, the copies kept in it; for the run going,
// the texts it was given (`run.files`), whatever became of the files since. They are handed up as
// listed (onPrompts(files)), for j / k to walk; `selectedPrompt` is the rel of the one the keyboard
// is on, shaded as a chosen file is.
export default function RunModal({ task, run, runs, saved, folder, file, selectedPrompt, onPrompts, onPreview, onClose, onStop, onAnswer, onContinue }) {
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
  const prompts = !task
    ? []
    : wanted
      ? (record?.files || []).map((name) => ({ name, rel: `${task.rel}/${wanted}/${name}` }))
      : Object.entries(shown?.files || {})
          .filter(([, text]) => typeof text === "string")
          .map(([name, text]) => ({ name, rel: `${task.rel}/${name}`, url: `data:text/plain;charset=utf-8,${encodeURIComponent(text)}` }));
  const promptsKey = prompts.map((f) => `${f.rel}\n${f.url || ""}`).join("\n");
  useEffect(() => {
    onPrompts(prompts);
  }, [promptsKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const where = shown?.machine && !queued ? ` · ${shown.machine}` : "";
  const when = record ? ` · ${formatDateTime(record.startedAt)}` : "";
  // The head's two rows: the folder the run works in, and the command line it was started with.
  const cwd = shown?.cwd || "";
  const command = shown?.command || "";
  const [fullCommand, setFullCommand] = useState(false); // the command line is shown whole (a click on it)
  useEffect(() => {
    setFullCommand(false);
  }, [shown?.id]);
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
            {(cwd || command) && (
              <div className={styles.head} onWheel={(e) => scrollWith(listRef.current, e)}>
                {cwd && (
                  <span className={styles.cwd} title={cwd}>
                    {cwd}
                  </span>
                )}
                {command && (
                  <span
                    className={`muted ${styles.command}`}
                    data-full={fullCommand}
                    title={command}
                    onClick={() => {
                      // a click, not the end of a selection (the command can be copied)
                      if (!String(window.getSelection()).trim()) setFullCommand((v) => !v);
                    }}
                  >
                    {command}
                  </span>
                )}
              </div>
            )}
            <Transcript ref={listRef} run={shown} loading={!!wanted && !record} onAnswer={(body) => onAnswer(live, body)} />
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
          {prompts.length > 0 && (
            <div className={styles.prompts}>
              <div className="muted">{t("ai.prompts")}</div>
              <ul className={styles.promptList}>
                {prompts.map((f) => (
                  <li key={f.rel} data-selected={f.rel === selectedPrompt}>
                    <button
                      type="button"
                      className={styles.promptName}
                      tabIndex={-1}
                      onClick={(e) => {
                        e.currentTarget.blur(); // a focused button would keep space and q from the page
                        onPreview(f);
                      }}
                    >
                      {f.name}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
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
// the run's line (see MachinesModal). `loading`: a record is being read, nothing to say yet.
export function RunItems({ run, loading = false, onAnswer }) {
  return (
    <>
      {(run?.items || []).map((item, i) => (
        <Item key={i} item={item} pending={run.pending?.i === i} billed={run.billed} onAnswer={onAnswer} />
      ))}
      {!loading && (!run || ((run.status === "running" || run.status === "queued") && !run.pending)) && <Working run={run} />}
    </>
  );
}

// The transcript, with the app's scrollbar at its right, scrolled to its end as it grows until it is
// scrolled up: a wheel up lets go of the end at once (a small one too: with the content growing many
// times a second, a scroll position within a few pixels of the end would be snapped back before the
// next wheel tick), and scrolling to the end again follows it again (the ref is its scrolling
// element). It begins with the prompt Claude was given (the
// run's `input`, under the task's title), when the run has it. `loading`: a record is being read,
// nothing to say yet.
const Transcript = forwardRef(function Transcript({ run, loading, onAnswer }, ref) {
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
      {run?.input && <UserItem item={{ text: run.task?.title || run.input.split(/\r?\n/)[0], input: run.input }} />}
      <RunItems run={run} loading={loading} onAnswer={onAnswer} />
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

function Item({ item, pending, billed, onAnswer }) {
  switch (item.type) {
    case "text":
      return <div className={styles.text}>{item.text}</div>;
    case "user": // what the run was gone on with, typed under its transcript, and the files given with it
      return <UserItem item={item} />;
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

// What was given to Claude: the first prompt (under the task's title) or a message the run was gone
// on with, as `❯ <text>`, in bold, with the files given with it under it; while the message waits for
// the turn going to end (`queued`), or was dropped as the run stopped or failed (`cancelled`), the
// line says so, greyed. A click on the line shows under it, in grey, the whole text Claude got
// (`input`: with the files' paths and what to do after); a click again hides it.
export function UserItem({ item }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const note = item.queued ? t("ai.queuedMessage") : item.cancelled ? t("ai.cancelled") : "";
  return (
    <div className={styles.user} data-waiting={!!item.queued || !!item.cancelled}>
      <button
        type="button"
        className={styles.userHead}
        tabIndex={-1}
        disabled={!item.input}
        title={item.input ? t(open ? "ai.hideInput" : "ai.showInput") : undefined}
        onClick={(e) => {
          e.currentTarget.blur();
          setOpen((o) => !o);
        }}
      >
        {`❯ ${item.text}`}
        {note && <span className={styles.userNote}>{` · ${note}`}</span>}
      </button>
      {(item.files || []).length > 0 && <div className={styles.userFiles}>{item.files.join("  ·  ")}</div>}
      {open && item.input && <pre className={styles.userInput}>{item.input}</pre>}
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
