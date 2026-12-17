import { useTranslation } from "react-i18next";
import { useEffect, useMemo, useRef, useState } from "react";
import { Modal, TextArea, Checkbox, ScrollArea, scrollWith, showToast } from "@ui";
import MachineDot from "@components/MachineDot";
import ConfirmModal from "@components/ConfirmModal";
import { StopIcon, XIcon } from "@components/icons";
import { formatDateTime } from "@utils/task";
import { useHere, findHere } from "@utils/here";
import * as api from "../api";
import { duration } from "../duration";
import { isGoing } from "../useRuns";
import { RunItems } from "../RunModal/RunModal";
import Continue, { Given } from "../Continue";
import PromptTools from "../PromptTools";
import styles from "./machines.module.css";

const REFRESH_MS = 5000; // how often the machines are asked for while the dialog is open
// The tm commands a machine can be given, typed as "/restart" (TM_COMMANDS in utils/tmcommand.js);
// "/exec" takes a shell command after it, the one with an argument: `/exec "ls -la"`.
const COMMANDS = ["restart", "start", "stop", "push", "pull", "status", "exec"];
const WITH_ARG = ["exec"];
const PICKED_KEY = "machines.picked"; // the names of the machines ticked, kept for the next time
const SHOWN_MAX = 30; // how many commands the result area keeps, the latest
// What a machine's sub items are: the latest RECENT_MAX things run on it, and every one of the last
// RECENT_MS (as the machines keep their runs, see ai/store.js); one still going is always among them.
const RECENT_MAX = 10;
const RECENT_MS = 48 * 60 * 60 * 1000;
const LATEST = Symbol("latest"); // as what the right side shows: the last thing run on the machine, whichever it is

// What a command printed, as plain text: no colour codes, a line rewritten in place as lines.
const plain = (text) =>
  String(text || "")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\r\n?/g, "\n");

function readPicked() {
  try {
    const v = JSON.parse(localStorage.getItem(PICKED_KEY));
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : null;
  } catch (e) {
    return null;
  }
}

// The machines and what Claude Code runs on them, opened from the header ("Machine runs"): the prompt
// in the first row, and under it two sides.
//
// The prompt: enter runs it (⌘ / ctrl + enter, or shift + enter, makes a new line; there is no run
// button), which starts Claude Code with it on every machine ticked, with the files given with it:
// files and images dropped on the box, or pasted into it, listed under it by name, each with a cross
// that takes it back; they are sent once (onUpload(files), resolving to their keys, null when
// refused) and go to every machine, into the run's own folder there, where Claude is told to read
// them (onRun(machine, prompt, keys),
// resolving to the run, or null when refused), on no task, in the home folder there. Once run, the
// prompt is emptied and stays as its placeholder (tab brings it back as text). A prompt that starts
// with "/" is a tm command, not a prompt for Claude: "/restart" runs `tm restart` on every machine
// ticked (POST /api/ai/machine/command; each machine starts it in a process of its own, so a restart
// of the daemon that got the command goes through), and `/exec "ls -la"` runs that shell command
// there, in the home folder of its user (`tm exec`). While only "/" and the start of a name are
// typed, the commands that fit are listed under the first line (↑ / ↓ move, enter or tab takes one,
// a click too; "/exec" is taken with a space after it, for its command).
//
// On the left a tree: the machines that sync with this server (GET /api/ai/machines, asked again
// every few seconds while open), each with its dot, a tick to run on it once its taskmgrd is
// connected (for a prompt it has to run Claude Code too, AI_RUNNER=1 there: a machine that does not
// takes the / commands only), and at the right end of its row "running" while something of it goes,
// or that it waits for an answer. Under each machine, as its sub items, everything run on it that
// the server has, newest first, one a row: the runs of Claude (`runs` is every run the server has, by
// id, see useRuns: the prompts of this dialog, the runs on a task and those in a space, from the new
// task dialog's Execute, each under the machine it is on, its `machine`), named `❯ <the task's title,
// or the prompt's first line>`, and the tm commands (`commands`, by id, with what each printed so
// far), named `$ tm restart`, or, for /exec, `$ <the shell command's first line>`; of them, the ten latest and those of the last 48 hours. One still going has a mark at its right end, one that failed is red;
// when it was run is at the right end of its row, and how it went is in its tip, after the work and
// repository of a run that is in one. A machine that has runs but does not sync with this server
// (the server itself, whose own tasks run on it) has a row too, after the others: its name only,
// with no dot and nothing to tick.
//
// On the right the machine picked, its head: the folder the run shown works in there (its `cwd`;
// the machine's name while no run of Claude is shown), and under it, for a machine that takes the /
// commands only, that it does; at the head's right end, staying there as the side scrolls, a stop
// button while Claude goes: for the run shown, or, with the list shown, the machine's only run going
// (none while several go there: which one is picked on the left). Then, after a click on the machine's own row and to begin with, the
// list of everything run on it that the server has, newest first, one a row: when, what, and how it
// went (its input), and under it, in grey and three lines at most, its final output: the last text
// Claude wrote in the run, or what the command printed; a click on a row unfolds it in place, its input and its
// final output whole, and a click again folds it (the row is not gone into: a run's transcript is
// behind its sub item on the left). A click on a machine's row
// does not tick it: only its box does. Else one
// thing run on it, never several: the sub item clicked, or what was just run. Its line says when and what, with how it
// goes at its right end (the head's button stops it: onStop(run)); a click on a run's line
// shows under it, in grey, the command line Claude Code was started with (the run's `command`: the
// binary's path and its arguments), a click again hides it. Under a command's line,
// what it prints as it prints it, as the terminal there does. Under a run's line, its transcript as
// it grows, as the run dialog shows a task's: Claude's text, the tools it calls, and what it asks,
// answered right there (onAnswer(run, body)). At the bottom of the side, under the transcript and
// staying there as it scrolls, for a run going or over with a session, a box to
// go on with its conversation (see ../Continue; onContinue(run, text, files, after), resolving to whether it
// was taken; `files` the Files dropped on the box, `after` what its checkboxes say Claude does with the changes): the run is running again, what was typed an item of its transcript (sent while the run still goes, the message waits, its item saying so, and is the next turn once this one is done).
// Under the machine's list instead (after a click on its row), for a machine that runs Claude Code:
// the same kind of box for a prompt to run on this machine alone (the first row's goes to every
// machine ticked, this one takes no tick), without the checkboxes; enter starts Claude Code with it
// there, as the first row does (onUpload, then onRun(machine, prompt, keys)), with the files dropped
// on it, and the new run is the list's first row. The side follows its end while it is scrolled to the
// end, has the app's own scrollbar at its right edge (ScrollArea, always there), and a wheel turned
// anywhere over it scrolls it. What was just run shows: on the machine picked when it is one of those run on, else on the
// first of them. A machine that refuses a command says so in a sub item of its own; one whose tm is
// older sends no output, and its command stays "running".
//
// The machine this computer is (see @utils/here: found by itself, where the browser lets the page
// ask) says so beside its name, "this device": its folders are opened on it. A machine that is not
// in touch has a cross at the right end of its row, which forgets it once confirmed (DELETE
// /api/ai/machines/<name>): gone for good, it would stay in the list otherwise. onForget(name) then
// tells the page, whose tree named the machine beside the folders it synced.
export default function MachinesModal({ isOpen, runs, commands, onRun, onUpload, onStop, onAnswer, onContinue, onForget, onClose }) {
  const { t } = useTranslation();
  const [machines, setMachines] = useState(null); // null until first answered
  const [error, setError] = useState("");
  const [prompt, setPrompt] = useState("");
  const [given, setGiven] = useState([]); // the Files dropped on the prompt, or pasted into it, to give with it
  const [givenOver, setGivenOver] = useState(false); // a file is being dragged over the prompt
  const give = (list) => {
    const files = [...(list || [])];
    if (files.length) setGiven((old) => [...old, ...files]);
    return files.length > 0;
  };
  const draggedFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  const [sent, setSent] = useState(null); // the prompt as it was last run: the placeholder of the emptied box, tab brings it back
  const [picked, setPicked] = useState(readPicked); // names; null: nothing chosen yet, a lone machine is
  const [busy, setBusy] = useState(false);
  const promptRef = useRef(null);
  const [menu, setMenu] = useState({ off: false, index: 0 }); // the commands listed under "/": put away, and the one the keys are on
  const here = useHere();
  const [forgetting, setForgetting] = useState(null); // the name of the machine asked to be forgotten
  const [forgetBusy, setForgetBusy] = useState(false);
  const loadRef = useRef(null);
  // What the right side shows: { machine, key }, a machine and one of the things run on it (null: the
  // list of them; LATEST: the last one, so what was just run shows by itself).
  const [selected, setSelected] = useState(null);
  const [refused, setRefused] = useState([]); // the commands a machine refused: { key, machine, command, at, error }
  const [commandOpen, setCommandOpen] = useState(false); // the command line the run shown was started with is shown under its line (a click on it)
  const [unfolded, setUnfolded] = useState(() => new Set()); // the keys of the rows of the list on the right that are unfolded
  const unfold = (key) => {
    if (String(window.getSelection?.() || "")) return; // text was being selected in the row, not the row clicked
    stick.current = false; // the list stays where it is read
    setUnfolded((old) => {
      const next = new Set(old);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };
  const outRef = useRef(null);
  const stick = useRef(true); // the result area is at its end, and follows it

  useEffect(() => {
    if (!isOpen) return undefined;
    let stale = false;
    const load = () =>
      api.getMachines().then(
        (d) => {
          if (stale) return;
          setMachines(d.machines);
          setError("");
          findHere(d.machines);
        },
        (e) => {
          if (!stale) setError(e.message);
        },
      );
    loadRef.current = load;
    load();
    const id = setInterval(load, REFRESH_MS);
    return () => {
      stale = true;
      loadRef.current = null;
      clearInterval(id);
    };
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) promptRef.current?.focus();
  }, [isOpen]);

  // A machine can be ticked once connected; a prompt goes to those of the ticked that run Claude Code,
  // a / command to all of them.
  const isCommand = prompt.trimStart().startsWith("/");
  const ready = (machines || []).filter((m) => m.linked);
  const isPicked = (m) => m.linked && (picked ? picked.includes(m.name) : ready.length === 1);
  const chosen = ready.filter(isPicked);
  const targets = chosen.filter((m) => isCommand || m.runner);
  const keepPicked = (next) => {
    setPicked(next);
    try {
      localStorage.setItem(PICKED_KEY, JSON.stringify(next));
    } catch (e) {
      /* not kept, then */
    }
  };
  const toggle = (m, on) => keepPicked([...new Set([...(picked || chosen.map((x) => x.name)).filter((n) => n !== m.name), ...(on ? [m.name] : [])])]);

  // The runs still going, newest first, by machine.
  const runsOf = useMemo(() => {
    const by = {};
    for (const r of Object.values(runs || {})) {
      if (!r.machine || !isGoing(r)) continue;
      (by[r.machine] ||= []).push(r);
    }
    for (const list of Object.values(by)) list.sort((a, b) => b.startedAt - a.startedAt);
    return by;
  }, [runs]);

  const stateOf = (r) =>
    r.status === "queued"
      ? t("ai.queued", { machine: r.machine })
      : r.pending
        ? t("ai.waiting")
        : r.status === "running"
          ? t("ai.running")
          : r.status === "done"
            ? t("ai.done", { time: duration(r.endedAt - r.startedAt) })
            : r.status === "stopped"
              ? t("ai.stopped")
              : t("ai.failed");

  const forget = async () => {
    setForgetBusy(true);
    try {
      await api.forgetMachine(forgetting);
      setMachines((list) => list && list.filter((m) => m.name !== forgetting));
      onForget?.(forgetting); // the folders it synced are the server's own now: the page says so
    } catch (e) {
      showToast(e.message, 6000, "bottom", "error");
      loadRef.current?.(); // gone already: as it is now
    } finally {
      setForgetBusy(false);
      setForgetting(null);
    }
  };

  const canRun = !busy && !!prompt.trim() && targets.length > 0;
  // Once run, the box is emptied and what was run stays in it as its placeholder, grey and not to be
  // edited; tab in the empty box brings it back as text.
  const ran = () => {
    setSent(prompt);
    setPrompt("");
  };
  // What was just run shows: on the machine picked when it is one of those run on, else on the first of them.
  const showOneOf = (names) => {
    if (names.length) setSelected({ machine: names.includes(selName) ? selName : names[0], key: LATEST });
  };
  const runCommand = async () => {
    const command = prompt.trim();
    const at = Date.now();
    const results = await Promise.all(
      targets.map((m) =>
        api.runMachineCommand(m.name, command).then(
          () => ({ machine: m.name }), // shown as the server tells of it (see `commands`)
          (e) => ({ key: `${at}.${m.name}`, machine: m.name, command, at, error: e.message }),
        ),
      ),
    );
    if (results.some((r) => !r.error)) ran();
    stick.current = true; // what was just run is shown, wherever the area was
    setRefused((list) => [...list, ...results.filter((r) => r.error)].slice(-SHOWN_MAX));
    showOneOf(results.map((r) => r.machine));
  };
  // What was run on each machine, newest first: Claude's runs, the tm commands, and the commands it
  // refused: all of them (the list on the right), and the recent ones, the machine's sub items in the
  // list on the left.
  const allFeeds = useMemo(() => {
    const by = {};
    const add = (x) => x.machine && (by[x.machine] ||= []).push(x);
    for (const r of Object.values(runs || {})) {
      add({ kind: "run", key: r.id, machine: r.machine, at: r.startedAt, run: r });
    }
    for (const c of Object.values(commands || {})) {
      add({ kind: "command", key: c.id, machine: c.machine, at: c.startedAt, command: c.arg ? c.arg.split("\n")[0] : `tm ${c.command}`, c });
    }
    for (const x of refused) add({ kind: "refused", ...x });
    for (const list of Object.values(by)) list.sort((a, b) => b.at - a.at);
    return by;
  }, [runs, commands, refused]);
  const feeds = useMemo(() => {
    const by = {};
    const now = Date.now();
    const going = (x) => (x.kind === "run" ? isGoing(x.run) : x.kind === "command" && !x.c.done);
    for (const [name, list] of Object.entries(allFeeds)) {
      by[name] = list.filter((x, i) => i < RECENT_MAX || now - x.at <= RECENT_MS || going(x));
    }
    return by;
  }, [allFeeds]);
  // The machine picked in the list (a click on its row, or on one of its sub items), and the one thing
  // run on it that the right side shows: the sub item clicked, else the last one run. The first
  // machine until one is picked, or when the one picked is gone.
  // The rows of the list: the machines, then those something ran on that are not among them (`own`:
  // the server itself), by name.
  const rows = useMemo(() => {
    if (!machines) return null;
    const known = new Set(machines.map((m) => m.name));
    const others = Object.keys(feeds)
      .filter((name) => !known.has(name))
      .sort((a, b) => a.localeCompare(b));
    return [...machines, ...others.map((name) => ({ name, own: true }))];
  }, [machines, feeds]);
  const sel = (rows || []).find((m) => m.name === selected?.machine) || (rows || [])[0] || null;
  const selName = sel ? sel.name : null;
  const selFeed = (selName && allFeeds[selName]) || [];
  const selKey = selected?.key ?? null;
  const shown = selKey === null ? null : (selKey === LATEST ? selFeed[0] : selFeed.find((x) => x.key === selKey)) || null;
  const show = (machine, key) => {
    stick.current = true;
    if (key === null && outRef.current) outRef.current.scrollTop = 0; // a machine's list, from its top
    setSelected({ machine, key });
    setCommandOpen(false);
  };
  // What a machine's row says at its right end: that it waits for an answer, or that something goes.
  const busyOf = (name) => {
    const going = runsOf[name] || [];
    if (going.some((r) => r.pending)) return { text: t("ai.waiting"), pending: true };
    if (going.length || Object.values(commands || {}).some((c) => c.machine === name && !c.done)) return { text: t("ai.running") };
    return null;
  };
  // The head's rows, for the run shown: the folder it works in (else the machine's name), and, for a
  // machine that takes the / commands only, that it does.
  const shownCwd = (shown?.kind === "run" && shown.run.cwd) || "";
  // The run the head's stop button stops.
  const selGoing = runsOf[selName] || [];
  const stoppable = shown ? (shown.kind === "run" && isGoing(shown.run) ? shown.run : null) : selGoing.length === 1 ? selGoing[0] : null;
  const headNote = sel && sel.linked && !sel.runner ? t("machines.commandsOnly") : "";
  // The side follows its end, whatever grew (a transcript grows with every word), until scrolled up:
  // a wheel up lets go of the end at once, however small (a position a few pixels from the end would
  // be snapped back on the next render, before the next wheel tick), scrolling to the end again
  // follows it again.
  useEffect(() => {
    const el = outRef.current;
    if (el && stick.current && shown) el.scrollTop = el.scrollHeight; // the list is read from its top, the newest
  });
  // How a command goes, and in which colour.
  const commandState = (c) => {
    if (!c.done) return { text: t("ai.running"), tone: "muted" };
    if (c.code === 0) return { text: t("machines.commandDone"), tone: "ok" };
    if (c.code === null || c.code === undefined) return { text: t("machines.commandLost"), tone: "bad" };
    return { text: t("machines.commandFailed", { code: c.code }), tone: "bad" };
  };
  const runTone = (r) => (r.pending ? "warn" : isGoing(r) || r.status === "stopped" ? "muted" : r.status === "done" ? "ok" : "bad");
  // One thing run: what it is called, how it goes (said, and in which colour), and whether it still goes.
  const about = (x) => {
    if (x.kind === "run") {
      const where = [x.run.task.work, x.run.task.repository].filter(Boolean).join("/"); // "" for a prompt of this dialog
      return { label: `❯ ${x.run.task.title}`, where, text: stateOf(x.run), tone: runTone(x.run), going: isGoing(x.run) };
    }
    if (x.kind === "refused") return { label: `$ ${x.command}`, text: x.error, tone: "bad", going: false };
    return { label: `$ ${x.command}`, ...commandState(x.c), going: !x.c.done };
  };
  // The final output of one thing run, for the list on the right: the last text Claude wrote in the
  // run (what went wrong, for one that failed with none), or what the command printed.
  const outputOf = (x) => {
    if (x.kind === "command") return plain(x.c.text).trim();
    if (x.kind !== "run") return "";
    const last = [...(x.run.items || [])].reverse().find((it) => it.type === "text" && String(it.text || "").trim());
    return last ? last.text.trim() : x.run.error || "";
  };
  // The commands that fit what is typed, while it is only "/" and the start of a name.
  const typed = /^\/[a-z]*$/i.test(prompt) ? prompt.slice(1).toLowerCase() : null;
  const options = typed === null || menu.off ? [] : COMMANDS.filter((c) => c.startsWith(typed) && c !== typed);
  const optionIndex = Math.min(menu.index, options.length - 1);
  const take = (c) => {
    setPrompt(`/${c}${WITH_ARG.includes(c) ? " " : ""}`);
    setMenu({ off: true, index: 0 });
    promptRef.current?.focus();
  };
  // esc empties the box first (the list of commands goes with it); in an empty box it closes the dialog.
  const clear = () => {
    setPrompt("");
    setMenu({ off: false, index: 0 });
  };
  // A prompt typed in the box under the machine's list: run on that machine alone, with the files
  // dropped on it; the run is the list's first row, and the list is scrolled to it. Resolves to
  // whether it was taken (the box empties then).
  const runOnSel = async (text, files) => {
    if (!sel || !text.trim()) return false;
    const keys = files.length ? await onUpload(files) : [];
    if (!keys) return false;
    const started = await onRun(sel.name, text, keys);
    if (!started) return false;
    show(sel.name, null);
    return true;
  };
  const run = async () => {
    if (!canRun) return;
    setBusy(true);
    try {
      if (isCommand) return await runCommand();
      // the files given with the prompt are sent once, and go to every machine it is run on
      const keys = given.length ? await onUpload(given) : [];
      if (!keys) return;
      const started = (await Promise.all(targets.map((m) => onRun(m.name, prompt, keys)))).filter(Boolean);
      if (started.length) {
        ran();
        setGiven([]);
      }
      showOneOf(started.map((r) => r.machine).filter(Boolean));
      stick.current = true;
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Modal isOpen={isOpen} onClose={onClose} title={t("machines.runTitle")} className={styles.modal} onEscape={prompt ? clear : undefined}>
        <div className={styles.body}>
          <div className={styles.top}>
            <div
              className={styles.promptWrap}
              data-over={givenOver}
              onDragOver={(e) => {
                if (!draggedFiles(e)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "copy";
                setGivenOver(true);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget)) setGivenOver(false);
              }}
              onDrop={(e) => {
                if (!draggedFiles(e)) return;
                e.preventDefault();
                setGivenOver(false);
                give(e.dataTransfer.files);
              }}
            >
              <TextArea
                ref={promptRef}
                value={prompt}
                className={styles.prompt}
                placeholder={sent || t("machines.promptHint")}
                minHeight={68}
                aria-label={t("machines.prompt")}
                onPaste={(e) => {
                  // an image copied, or files: given with the prompt, not pasted as text
                  if (give(e.clipboardData?.files)) e.preventDefault();
                }}
                onChange={(e) => {
                  setPrompt(e.target.value);
                  setMenu({ off: false, index: 0 });
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    // a new line, as plain enter is elsewhere (shift + enter too, by itself): enter runs
                    e.preventDefault();
                    if (!document.execCommand("insertText", false, "\n")) e.currentTarget.setRangeText("\n", e.currentTarget.selectionStart, e.currentTarget.selectionEnd, "end");
                  } else if (e.key === "Tab" && !e.shiftKey && !prompt && sent) {
                    e.preventDefault();
                    setPrompt(sent);
                    setMenu({ off: true, index: 0 });
                  } else if (options.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                    e.preventDefault();
                    setMenu({
                      off: false,
                      index: (optionIndex + (e.key === "ArrowDown" ? 1 : options.length - 1)) % options.length,
                    });
                  } else if (options.length && (e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    take(options[optionIndex]);
                  } else if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    run();
                  }
                }}
              />
              {/* under it: the files given, and at the right end the model and enter */}
              <div className={styles.under}>
                <Given files={given} busy={busy} onRemove={(i) => setGiven((old) => old.filter((_, k) => k !== i))} />
                <PromptTools disabled={!canRun} onSubmit={run} />
              </div>
              {options.length > 0 && (
                <ul className={styles.commands} role="listbox">
                  {options.map((c, i) => (
                    <li
                      key={c}
                      role="option"
                      aria-selected={i === optionIndex}
                      className={styles.command}
                      onMouseDown={(e) => {
                        e.preventDefault(); // the prompt keeps the focus
                        take(c);
                      }}
                      onMouseEnter={() => setMenu({ off: false, index: i })}
                    >
                      /{c}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          {error && <div className={styles.error}>{error}</div>}
          {machines === null && !error && <div className="muted">{t("common.loading")}</div>}

          {rows && (
            <div className={styles.panes}>
              <ul className={styles.machines}>
                {rows.length === 0 && <li className={`muted ${styles.hint}`}>{t("machines.none")}</li>}
                {rows.map((m) => (
                  <li key={m.name}>
                    <div className={styles.machine} data-ready={!!m.linked} data-selected={m.name === selName} onClick={() => show(m.name, null)}>
                      <span className={styles.tick} onClick={(e) => e.stopPropagation()}>
                        <Checkbox checked={isPicked(m)} disabled={!m.linked} onChange={(on) => toggle(m, on)} />
                      </span>
                      <span className={styles.name}>{m.name}</span>
                      {!m.own && <MachineDot machine={m} />}
                      {m.name === here && <span className={`muted ${styles.note}`}>{t("machines.here")}</span>}
                      {busyOf(m.name) && (
                        <span className={`muted ${styles.busy}`} data-pending={!!busyOf(m.name).pending}>
                          {busyOf(m.name).text}
                        </span>
                      )}
                      {!m.own && !m.linked && !m.online && (
                        <button
                          type="button"
                          className={styles.forget}
                          tabIndex={-1}
                          onClick={(e) => {
                            e.stopPropagation();
                            setForgetting(m.name);
                          }}
                          title={t("machines.forget", { name: m.name })}
                          aria-label={t("machines.forget", { name: m.name })}
                        >
                          <XIcon />
                        </button>
                      )}
                    </div>
                    {(feeds[m.name] || []).map((x) => {
                      const a = about(x);
                      return (
                        <div
                          key={x.key}
                          className={styles.sub}
                          data-selected={x === shown}
                          data-tone={a.tone}
                          onClick={() => show(m.name, x.key)}
                          title={[a.where, formatDateTime(x.at), a.text].filter(Boolean).join(" · ")}
                        >
                          <span className={styles.subLabel}>{a.label}</span>
                          {a.going && <span className={styles.subMark} aria-hidden="true" />}
                          <span className={styles.subWhen}>{formatDateTime(x.at)}</span>
                        </div>
                      );
                    })}
                  </li>
                ))}
              </ul>

              <div className={styles.right}>
                {sel && (
                  <div className={styles.rightHead} onWheel={(e) => scrollWith(outRef.current, e)}>
                    <div className={styles.rightText}>
                      <span className={styles.rightName} title={shownCwd || sel.name}>
                        {shownCwd || sel.name}
                      </span>
                      {headNote && (
                        <span className={`muted ${styles.rightStatus}`} title={headNote}>
                          {headNote}
                        </span>
                      )}
                    </div>
                    {stoppable && (
                      <button
                        type="button"
                        className={`btn ${styles.stop}`}
                        tabIndex={-1}
                        onClick={(e) => {
                          e.currentTarget.blur();
                          onStop(stoppable);
                        }}
                        title={t("ai.stop")}
                        aria-label={t("ai.stop")}
                      >
                        <StopIcon />
                      </button>
                    )}
                  </div>
                )}
                <ScrollArea
                  ref={outRef}
                  always
                  className={styles.output}
                  contentClassName={styles.outputBody}
                  tabIndex={-1}
                  aria-label={t("machines.output")}
                  onWheel={(e) => {
                    if (e.deltaY < 0) stick.current = false; // the reader goes up: the end is let go of at once, however little
                  }}
                  onScroll={(e) => {
                    const el = e.currentTarget;
                    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 2; // at the end again: followed again
                  }}
                >
                  {sel && !shown && selFeed.length === 0 && <div className={styles.outputHint}>{t("machines.outputHint")}</div>}
                  {sel && !shown && selFeed.length > 0 && (
                    <div className={styles.runList}>
                      {selFeed.map((x) => {
                        const a = about(x);
                        const out = outputOf(x);
                        return (
                          <div key={x.key} className={styles.runRow} data-open={unfolded.has(x.key)} onClick={() => unfold(x.key)} title={a.where}>
                            <div className={styles.runHead}>
                              <span className={styles.entryWhen}>{formatDateTime(x.at)}</span>
                              <span className={styles.runLabel}>{a.label}</span>
                              <span className={styles.entryState} data-tone={a.tone}>
                                {a.text}
                              </span>
                            </div>
                            {out && <div className={styles.runOut}>{out}</div>}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {shown && (
                    <div key={shown.key} className={styles.entry}>
                      <div className={styles.entryHead}>
                        <span className={styles.entryWhen}>{formatDateTime(shown.at)}</span>
                        {shown.kind === "run" && shown.run.command ? (
                          <button
                            type="button"
                            className={styles.entryCommand}
                            data-link="true"
                            tabIndex={-1}
                            title={t(commandOpen ? "ai.hideCommand" : "ai.showCommand")}
                            onClick={(e) => {
                              e.currentTarget.blur();
                              setCommandOpen((v) => !v);
                            }}
                          >
                            {about(shown).label}
                          </button>
                        ) : (
                          <span className={styles.entryCommand}>{about(shown).label}</span>
                        )}
                        <span className={styles.entryState} data-tone={about(shown).tone} title={shown.run?.error || ""}>
                          {about(shown).text}
                        </span>
                      </div>
                      {shown.kind === "run" && commandOpen && shown.run.command && <pre className={styles.entryInput}>{shown.run.command}</pre>}
                      {shown.kind === "run" && (
                        <div className={styles.runBody}>
                          <RunItems run={shown.run} onAnswer={(body) => onAnswer(shown.run, body)} />
                        </div>
                      )}
                      {shown.kind === "command" && shown.c.text && <pre className={styles.entryText}>{plain(shown.c.text)}</pre>}
                    </div>
                  )}
                </ScrollArea>
                {shown?.kind === "run" && onContinue && (isGoing(shown.run) || shown.run.sessionId) && (
                  <div className={styles.foot}>
                    <Continue
                      after={shown.run.after || null}
                      onSend={(text, files, after) => {
                        stick.current = true; // what comes of it is followed
                        return onContinue(shown.run, text, files, after);
                      }}
                    />
                  </div>
                )}
                {/* under the machine's list, for a machine that runs Claude Code: a prompt for this machine alone */}
                {sel && !shown && sel.linked && sel.runner && onRun && (
                  <div className={styles.foot}>
                    <Continue key={sel.name} withAfter={false} placeholder={t("machines.machinePromptHint", { name: sel.name })} label={t("machines.machinePrompt", { name: sel.name })} onSend={runOnSel} />
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </Modal>
      <ConfirmModal
        isOpen={!!forgetting}
        title={t("machines.forgetTitle")}
        message={forgetting ? t("machines.forgetConfirm", { name: forgetting }) : ""}
        busy={forgetBusy}
        onCancel={() => setForgetting(null)}
        onConfirm={forget}
      />
    </>
  );
}
