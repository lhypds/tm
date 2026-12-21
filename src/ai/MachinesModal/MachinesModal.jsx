import { useTranslation } from "react-i18next";
import { useEffect, useMemo, useRef, useState } from "react";
import { Modal, TextArea, Checkbox, ScrollArea, scrollWith, showToast } from "@ui";
import MachineDot from "@components/MachineDot";
import ConfirmModal from "@components/ConfirmModal";
import { StopIcon, XIcon } from "@components/icons";
import { formatDateTime, previewKind } from "@utils/task";
import { useShortcuts, withKey } from "@utils/keys";
import { useHere, findHere } from "@utils/here";
import * as api from "../api";
import { duration } from "../duration";
import { isGoing } from "../useRuns";
import { RunItems } from "../RunModal/RunModal";
import Continue, { Given } from "../Continue";
import { SHOWN as AFTER_SHOWN } from "../AfterChecks";
import PromptTools from "../PromptTools";
import styles from "./machines.module.css";

const REFRESH_MS = 5000; // how often the machines are asked for while the dialog is open
// The tm commands a machine can be given, typed as "/restart" (TM_COMMANDS in utils/tmcommand.js);
// "/exec" takes a shell command after it, the one with an argument: `/exec "ls -la"`.
const COMMANDS = ["restart", "start", "stop", "push", "pull", "status", "exec"];
const WITH_ARG = ["exec"];
// Whether a message typed to a run of Claude is one of those commands instead ("/restart", "/exec ls").
const isTmCommand = (text) => COMMANDS.includes((/^\s*\/([a-z]+)(\s|$)/i.exec(text) || [])[1]?.toLowerCase());
const PICKED_KEY = "machines.picked"; // the names of the machines ticked, kept for the next time
const ORDER_KEY = "machines.order"; // the names of the machines in the order they were dragged into
const SCROLL_STEP = 64; // what j / k scroll a transcript by, inside the right side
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

function readOrder() {
  try {
    const v = JSON.parse(localStorage.getItem(ORDER_KEY));
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch (e) {
    return [];
  }
}

// The areas of the dialog the keyboard moves between (h j k l), and which one is where from each.
const NEXT_AREA = {
  prompt: { j: "files" },
  files: { k: "prompt", j: "all" }, // the files given with the prompt (j / k from one to the next)
  all: { k: "files", j: "machines", l: "content" },
  machines: { k: "all", l: "content" }, // l from the left goes straight to what the right side shows
  right: { k: "prompt", h: "machines", j: "content" }, // the head: the run's folder (enter goes into the content)
  content: { k: "right", h: "machines", j: "foot" }, // what the right side shows: a run, a command, or the list
  foot: { k: "content", h: "machines", j: "footFiles" },
  footFiles: { k: "foot", j: "checks" }, // and those given with the message there
  checks: { k: "footFiles", h: "machines" }, // j / k move from checkbox to checkbox there
};
const DIRECTION = { h: "h", j: "j", k: "k", l: "l", left: "h", down: "j", up: "k", right: "l" };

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
// The prompt: enter runs it, and so does ⌘ / ctrl + enter, also from outside its text (shift + enter makes a new line; there is no run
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
//
// Under the prompt, at the left, "On all machines": ticked while every machine that can be is, a tick
// ticks them all and an untick unticks them all; unticking one machine unticks it too. The machines
// are in the order they were dragged into (by their row; kept in the browser), the others after them.
//
// The keyboard: the dialog has four areas, the prompt, the machines (left), the right side and the
// box under it, and between the prompt and the machines "On all machines" (j from the prompt; space
// ticks it there), the files given with either box, between it and its checkboxes (j / k from one to
// the next, space previews one, d takes it back), and under the box at the bottom right its checkboxes (j from the box, and j / k from
// one to the next, space ticks it); nothing has the keys as it opens (j or k then goes to the prompt, not into it). Outside a text box, h j k l (or the arrows) move
// between them: a box the keys are on is grey, and enter goes into its text (white again, esc comes
// back out to it); on the machines their row picked is grey, on the right side its head, and under
// the head what it shows: a run or a command, grey until gone into (white again), or the machine's
// list, whose rows j / k go through at once (and on past its ends). enter goes into a list (as j / k do where no area is that
// way): in the machines j / k move from row to row (a machine and its sub items, each shown on the
// right as a click would) and enter goes into the right side; space, anywhere but in a text box, ticks
// the machine picked (or unticks it); in the right
// side j / k move from row to row of the machine's list (enter shows one, space unfolds it in place) or scroll the
// transcript. esc comes out again: of a text box, then of the list, then closes the dialog. h / l
// from inside a list go on to the area beside it.
//
// Each thing run that is over can be removed from the list (DELETE /api/ai/runs/<id>, or
// /api/ai/commands/<id>; a run's record in its task folder stays): the × at the right end of its sub
// item, shown under the pointer, or d on the row the keys are on, then d again (or enter) in the
// confirm.
export default function MachinesModal({ isOpen, paused = false, runs, commands, onRun, onUpload, onStop, onAnswer, onContinue, onForget, onPreview, onClose }) {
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
  const [order, setOrder] = useState(readOrder); // names, in the order they were dragged into
  const [drag, setDrag] = useState(null); // { name, over, side }: the machine dragged, and the row it would go before ("before") or after
  const [area, setArea] = useState(null); // the area the keyboard is on: "prompt", "machines", "right" (the head), "content", "foot"... or none
  const [mode, setMode] = useState("area"); // "type": in a text box, "area": on an area, "inside": on the rows of one
  const [cursor, setCursor] = useState(0); // inside the right side: the row of the machine's list the keys are on
  const [removing, setRemoving] = useState(null); // the thing run asked to be removed (a row of the feeds)
  const [removeBusy, setRemoveBusy] = useState(false);
  const footRef = useRef(null);
  const continueRef = useRef(null); // the box to go on with the run shown: its checkboxes, for the keys
  const [checkAt, setCheckAt] = useState(0); // the one of them the keys are on
  const [fileAt, setFileAt] = useState(0); // the file given the keys are on (the prompt's, or the box's)
  const previewUrl = useRef(null); // the object URL of the file given last previewed, let go of at the next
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
    if (!isOpen) return;
    setArea(null); // nothing has the keys to begin with, and nothing is picked
    setSelected(null);
    setMode("area");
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
  const allPicked = ready.length > 0 && ready.every(isPicked);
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
  // The next command on the machine of the command shown, typed in the box under it: a /command as
  // it is ("/restart"), anything else a shell command (`/exec <it>`). Resolves to whether it was taken;
  // what it prints shows then, as the machine's latest.
  const continueCommand = async (machine, text) => {
    const line = text.trim();
    if (!line) return false;
    const command = line.startsWith("/") ? line : `/exec ${line}`;
    const at = Date.now();
    stick.current = true;
    try {
      await api.runMachineCommand(machine, command);
    } catch (e) {
      setRefused((list) => [...list, { key: `${at}.${machine}`, machine, command, at, error: e.message }].slice(-SHOWN_MAX));
    }
    setSelected({ machine, key: LATEST });
    return true;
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
    const list = [...machines, ...others.map((name) => ({ name, own: true }))];
    const at = (m) => (order.includes(m.name) ? order.indexOf(m.name) : order.length); // the others keep their place, after
    return list.map((m, i) => [m, i]).sort((a, b) => at(a[0]) - at(b[0]) || a[1] - b[1]).map(([m]) => m);
  }, [machines, feeds, order]);
  // Drop the machine dragged before or after the row it is over: the order of every row is kept.
  const drop = () => {
    if (!drag?.over || drag.over === drag.name) return setDrag(null);
    const names = rows.map((m) => m.name).filter((n) => n !== drag.name);
    names.splice(names.indexOf(drag.over) + (drag.side === "after" ? 1 : 0), 0, drag.name);
    setOrder(names);
    try {
      localStorage.setItem(ORDER_KEY, JSON.stringify(names));
    } catch (e) {
      /* not kept, then */
    }
    setDrag(null);
  };
  // Where the machine dragged would go, as the gap between rows (0 above the first, rows.length under
  // the last): after one row and before the next are the same gap, so the line is drawn in one place.
  // null when it is over nothing, or when dropping it there would leave it where it is.
  const dropGap = (() => {
    if (!rows || !drag?.over) return null;
    const at = rows.findIndex((m) => m.name === drag.over);
    const from = rows.findIndex((m) => m.name === drag.name);
    if (at < 0 || from < 0) return null;
    const gap = at + (drag.side === "after" ? 1 : 0);
    return gap === from || gap === from + 1 ? null : gap;
  })();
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
  // Back from a run (or a command) shown to its machine's list, with the keys on the row it was: the
  // machine's name before the head's path, or backspace.
  const back = () => {
    const i = selFeed.findIndex((x) => x.key === shown.key);
    show(selName, null);
    if (i >= 0) {
      setCursor(i);
      scrollToCursor(i);
    }
  };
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
  // A prompt typed in the box under the machine's list: run on that machine alone, with the files
  // dropped on it; the run is the list's first row, and the list is scrolled to it. Resolves to
  // whether it was taken (the box empties then).
  const runOnSel = async (text, files) => {
    if (!sel || !text.trim()) return false;
    if (text.trimStart().startsWith("/")) return continueCommand(sel.name, text); // a /command, as in the prompt at the top (it takes no files)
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

  // Remove a thing run that is over from the list, once confirmed: the server's event takes it out;
  // a command refused was never the server's, and goes from here.
  const removable = (x) => !!x && !about(x).going;
  const askRemove = (x) => removable(x) && setRemoving(x);
  const remove = async () => {
    const x = removing;
    setRemoveBusy(true);
    try {
      if (x.kind === "run") await api.deleteRun(x.run.id);
      else if (x.kind === "command") await api.deleteCommand(x.c.id);
      else setRefused((list) => list.filter((r) => r.key !== x.key));
    } catch (e) {
      showToast(e.message, 6000, "bottom", "error");
    } finally {
      setRemoveBusy(false);
      setRemoving(null);
    }
  };

  // The rows of the machines' list, as j / k walk them: each machine, then its sub items.
  const steps = (rows || []).flatMap((m) => [{ machine: m.name, key: null }, ...(feeds[m.name] || []).map((x) => ({ machine: m.name, key: x.key, x }))]);
  const stepAt = Math.max(
    0,
    steps.findIndex((r) => r.machine === selName && r.key === (shown ? shown.key : null)),
  );
  const listed = sel && !shown ? selFeed : []; // the rows of the right side's list, when it shows one
  const cursorAt = Math.min(cursor, listed.length - 1);
  // Into an area: the text of a box (focused), or the rows of a list.
  const enterArea = (a) => {
    if (a === "right") a = "content"; // the head has nothing to go into: what is under it
    setArea(a);
    if (a === "prompt") return promptRef.current?.focus();
    if (a === "foot") return footRef.current?.querySelector("textarea")?.focus();
    document.activeElement?.blur?.();
    setMode("inside");
  };
  // Out of a text box: by esc the keys stay on it (grey again, enter goes back in), else (a click
  // elsewhere) nothing has them.
  const escaping = useRef(false);
  const bodyRef = useRef(null); // the dialog's body: data-keys on it while h j k l moved last, not the mouse
  const leaveBox = (a) => {
    if (!escaping.current) setArea((old) => (old === a ? null : old));
    escaping.current = false;
    setMode("area");
  };
  const scrollToCursor = (i) =>
    requestAnimationFrame(() => outRef.current?.querySelectorAll("[data-row]")[i]?.scrollIntoView({ block: "nearest" }));
  // j / k inside a list: from row to row of the machines (each shown on the right as a click would),
  // of the right side's list, or, with a transcript there, a scroll of it.
  const moveRow = (dir) => {
    const by = dir === "j" ? 1 : -1;
    if (area === "machines") {
      const to = steps[Math.max(0, Math.min(steps.length - 1, stepAt + by))];
      if (to) show(to.machine, to.key);
    } else if (listed.length) {
      const i = Math.max(0, Math.min(listed.length - 1, cursorAt + by));
      setCursor(i);
      scrollToCursor(i);
    } else if (outRef.current) {
      stick.current = false;
      outRef.current.scrollTop += by * SCROLL_STEP;
    }
  };
  // h j k l on an area (or on none): to the area that way; a list with none that way is gone into,
  // and its rows moved on.
  const moveArea = (dir) => {
    let next = area ? NEXT_AREA[area][dir] : { j: "prompt", k: "prompt", l: "content" }[dir] || "machines";
    if (next === "foot" && !footRef.current) next = null;
    // a list of files given that has none is passed over
    if (next === "files" && !given.length) next = NEXT_AREA.files[dir];
    if (next === "footFiles" && !continueRef.current?.files().length) next = NEXT_AREA.footFiles[dir];
    if (next === "checks" && !continueRef.current?.checks) next = null; // a box without checkboxes
    if ((area === "files" || area === "footFiles") && (dir === "j" || dir === "k")) {
      const count = area === "files" ? given.length : continueRef.current?.files().length || 0;
      const i = Math.min(fileAt, count - 1) + (dir === "j" ? 1 : -1);
      if (i >= 0 && i < count) return setFileAt(i);
    }
    if ((next === "files" || next === "footFiles") && dir === "k") {
      setFileAt((next === "files" ? given.length : continueRef.current.files().length) - 1); // up into it: at its last
    } else if (next === "files" || next === "footFiles") setFileAt(0);
    // the checkboxes: j / k from one to the next, and on past the first up to what is above them
    if (area === "checks" && (dir === "j" || dir === "k")) {
      const i = checkAt + (dir === "j" ? 1 : -1);
      if (i >= AFTER_SHOWN.length) return;
      if (i >= 0) return setCheckAt(i);
    }
    if (next === "checks") setCheckAt(0);
    if (next) {
      setArea(next);
      setMode("area");
      if (next === "content") setCursor(dir === "k" ? listed.length - 1 : 0); // a list is come into at its near end (from the left, its first row)
    } else if ((area === "machines" || area === "content") && (dir === "j" || dir === "k")) {
      setMode("inside");
      moveRow(dir);
    }
  };
  useShortcuts((name) => {
    if (!isOpen || paused || forgetting || removing) return false;
    if (name === "backspace" && shown) {
      back();
      return true;
    }
    // ⌘ / ctrl + enter on the prompt, the files given with it or "On all machines" runs what is typed
    if (name === "cmd+enter" && (area === "prompt" || area === "files" || area === "all")) {
      run();
      return true;
    }
    // and on the box at the bottom right, its files or its checkboxes, sends what is typed there
    if (name === "cmd+enter" && (area === "foot" || area === "footFiles" || area === "checks")) {
      continueRef.current?.send();
      return true;
    }
    const dir = DIRECTION[name];
    // A checkbox or button clicked keeps the focus, and enter and space would then be its own, not
    // the area's the keys are moved to: it lets go of it.
    if (dir) document.activeElement?.blur?.();
    // and the mouse, where it was left, lights no row until it is moved again (see the body)
    if (dir && bodyRef.current) bodyRef.current.dataset.keys = "true";
    // The list of a machine on the right: j / k go from row to row as soon as the keys are on it, and
    // on past its first or last row to the area that way.
    if (area === "content" && listed.length && (dir === "j" || dir === "k")) {
      const i = cursorAt + (dir === "j" ? 1 : -1);
      if (i >= 0 && i < listed.length) {
        setCursor(i);
        scrollToCursor(i);
      } else moveArea(dir);
      return true;
    }
    // The machines, like that list: j / k go from row to row as soon as the keys are on them (come
    // back to with h, say), and k on the first row goes on up, to "On all machines".
    if ((mode === "inside" || area === "machines") && (dir === "j" || dir === "k")) {
      if (area === "machines" && dir === "k" && stepAt === 0) moveArea(dir);
      else {
        setMode("inside");
        moveRow(dir);
      }
      return true;
    }
    // space on "On all machines" ticks them all (or unticks them); anywhere else but in a text box it
    // ticks the machine picked on the left, or unticks it
    if ((area === "files" || area === "footFiles") && (name === "space" || name === "d")) {
      const list = area === "files" ? given : continueRef.current?.files() || [];
      const f = list[Math.min(fileAt, list.length - 1)];
      if (!f) return true;
      if (name === "d") {
        if (area === "files") setGiven((old) => old.filter((x) => x !== f));
        else continueRef.current.removeFile(list.indexOf(f));
        if (list.length === 1) setArea(area === "files" ? "prompt" : "foot");
      } else if (onPreview && previewKind(f.name)) {
        if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
        previewUrl.current = URL.createObjectURL(f);
        onPreview({ name: f.name, size: f.size, url: previewUrl.current, local: true });
      }
      return true;
    }
    if (name === "space" && area === "checks") {
      continueRef.current?.toggle(checkAt);
      return true;
    }
    if (name === "space" && area === "all") {
      if (ready.length) keepPicked(allPicked ? [] : ready.map((m) => m.name));
      return true;
    }
    if (name === "space" && area === "content" && listed[cursorAt]) {
      unfold(listed[cursorAt].key); // a row of the list on the right: its answer unfolded, or folded again
      return true;
    }
    if (name === "space") {
      if (sel?.linked) toggle(sel, !isPicked(sel));
      return true;
    }
    if (area === "machines" && (mode === "inside" || name === "d")) {
      const at = steps[stepAt];
      if (name === "d") {
        askRemove(at?.x);
        return true;
      }
      if (name === "enter") {
        enterArea("right");
        return true;
      }
    }
    if (area === "content" && (mode === "inside" || listed.length || name === "d")) {
      if (name === "enter" && listed[cursorAt]) {
        show(selName, listed[cursorAt].key); // into the one the keys are on, as a click on its sub item
        setMode("inside");
        return true;
      }
      if (name === "d") {
        askRemove(listed[cursorAt] || shown);
        return true;
      }
    }
    if (dir) moveArea(dir);
    else if (name === "enter" && !area) enterArea("prompt"); // nothing has the keys: into the prompt
    else if (name === "enter" && (area === "prompt" || area === "foot" || area === "machines" || area === "right" || area === "content")) enterArea(area);
    else return false;
    return true;
  });
  // esc: out of a text box first, then out of the area, then the dialog is closed.
  const escape = () => {
    const el = document.activeElement;
    if (el?.tagName === "TEXTAREA") {
      escaping.current = true;
      el.blur();
      return;
    }
    if (mode === "inside") return setMode("area");
    onClose();
  };
  const on = (a) => area === a && mode !== "type"; // the keys are on that area (a box not typed in, a list gone into or not)

  return (
    <>
      <Modal isOpen={isOpen} onClose={onClose} title={t("machines.runTitle")} className={styles.modal} onEscape={escape}>
        <div
          className={styles.body}
          ref={bodyRef}
          onMouseMove={(e) => delete e.currentTarget.dataset.keys}
          onClick={(e) => {
            // a checkbox ticked with the mouse does not keep the focus: enter would be its own then,
            // and not go into the prompt (a click by the keyboard has no detail)
            if (e.detail && e.target.matches?.('input[type="checkbox"]')) e.target.blur();
          }}
        >
          <div className={styles.top}>
            <div
              className={styles.promptWrap}
              data-over={givenOver}
              data-on={on("prompt")}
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
                onFocus={() => {
                  setArea("prompt");
                  setMode("type");
                }}
                onBlur={() => leaveBox("prompt")}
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
                    // ⌘ / ctrl + enter runs it, as it does from outside the text (shift + enter makes a new line)
                    e.preventDefault();
                    run();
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
              {/* under it: the files given, one a row; then "On all machines", and at the right end the model and enter */}
              <Given files={given} busy={busy} cursor={area === "files" ? Math.min(fileAt, given.length - 1) : null} cursorClassName={styles.checkOn} onRemove={(i) => setGiven((old) => old.filter((_, k) => k !== i))} />
              <div className={styles.under}>
                <span className={styles.all} data-on={on("all")}>
                  <Checkbox checked={allPicked} disabled={!ready.length} onChange={(on) => keepPicked(on ? ready.map((m) => m.name) : [])}>
                    {t("machines.all")}
                  </Checkbox>
                </span>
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
                {rows.map((m, i) => (
                  // The whole item, the machine and the runs under it, takes the machine dragged: before
                  // it in its upper half, after it in its lower one.
                  <li
                    key={m.name}
                    className={styles.machineItem}
                    data-drop={dropGap === i ? "before" : dropGap === rows.length && i === rows.length - 1 ? "after" : undefined}
                    onDragOver={(e) => {
                      if (!drag) return;
                      // The drag is the dialog's alone, here and in the drop: a browser extension that
                      // takes every drag of a text left to the document makes it a copy, which the
                      // row does not allow its drag, and the drop then never comes (as in the Scheduler).
                      e.stopPropagation();
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      const box = e.currentTarget.getBoundingClientRect();
                      const side = e.clientY < box.top + box.height / 2 ? "before" : "after";
                      if (drag.over !== m.name || drag.side !== side) setDrag({ ...drag, over: m.name, side });
                    }}
                    onDrop={(e) => {
                      if (!drag) return;
                      e.stopPropagation(); // see the dragover
                      e.preventDefault();
                      drop();
                    }}
                  >
                    <div
                      className={styles.machine}
                      data-ready={!!m.linked}
                      data-selected={!!selected && m.name === selName && !shown}
                      data-cursor={on("machines") && m.name === selName && !shown}
                      data-dragged={drag?.name === m.name}
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", m.name);
                        // After the drag has started: changing the row as it starts can end it at once.
                        setTimeout(() => setDrag({ name: m.name, over: null, side: null }));
                      }}
                      onDragEnd={() => setDrag(null)}
                      onClick={() => {
                        show(m.name, null);
                        setArea("machines");
                        setMode("inside");
                      }}
                    >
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
                          data-cursor={on("machines") && x === shown}
                          data-tone={a.tone}
                          onClick={() => {
                            show(m.name, x.key);
                            setArea("machines");
                            setMode("inside");
                          }}
                          title={[a.where, formatDateTime(x.at), a.text].filter(Boolean).join(" · ")}
                        >
                          <span className={styles.subLabel}>{a.label}</span>
                          {a.going && <span className={styles.subMark} aria-hidden="true" />}
                          <span className={styles.subWhen}>{formatDateTime(x.at)}</span>
                          {!a.going && (
                            <button
                              type="button"
                              className={styles.subRemove}
                              tabIndex={-1}
                              onClick={(e) => {
                                e.stopPropagation();
                                askRemove(x);
                              }}
                              title={withKey(t("machines.removeRun", { name: a.label }), "d")}
                              aria-label={t("machines.removeRun", { name: a.label })}
                            >
                              <XIcon />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </li>
                ))}
              </ul>

              <div className={styles.right}>
                {sel && (
                  <div className={styles.rightHead} data-on={on("right")} onWheel={(e) => scrollWith(outRef.current, e)}>
                    <div className={styles.rightText}>
                      {shown ? (
                        // a run or a command shown: its machine's name first, which goes back to its list
                        <span className={styles.rightPath}>
                          <button
                            type="button"
                            className={styles.rightBack}
                            tabIndex={-1}
                            title={withKey(t("machines.backToRuns", { name: sel.name }), "backspace")}
                            onClick={(e) => {
                              e.currentTarget.blur();
                              back();
                            }}
                          >
                            {sel.name}
                          </button>
                          {shownCwd && (
                            <>
                              <span className="muted">&gt;</span>
                              <span className={styles.rightName} title={shownCwd}>
                                {shownCwd}
                              </span>
                            </>
                          )}
                        </span>
                      ) : (
                        <span className={styles.rightName} title={sel.name}>
                          {sel.name}
                        </span>
                      )}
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
                  data-on={area === "content" && mode === "area" && !listed.length}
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
                      {selFeed.map((x, i) => {
                        const a = about(x);
                        const out = outputOf(x);
                        return (
                          <div
                            key={x.key}
                            data-row
                            className={styles.runRow}
                            data-open={unfolded.has(x.key)}
                            data-cursor={area === "content" && mode !== "type" && i === cursorAt}
                            onClick={() => {
                              unfold(x.key);
                              setArea("content");
                              setMode("inside");
                              setCursor(i);
                            }}
                            title={a.where}
                          >
                            <div className={styles.runHead}>
                              <span className={styles.entryWhen}>{formatDateTime(x.at)}</span>
                              <span className={styles.runLabel}>{a.label}</span>
                              <button
                                type="button"
                                className={styles.entryState}
                                data-tone={a.tone}
                                data-link="true"
                                tabIndex={-1}
                                title={t("machines.showRun")}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  show(selName, x.key);
                                }}
                              >
                                {a.text}
                              </button>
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
                  <div
                    className={styles.foot}
                    ref={footRef}
                    data-on={on("foot")}
                    onFocus={() => {
                      setArea("foot");
                      setMode("type");
                    }}
                    onBlur={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget)) leaveBox("foot");
                    }}
                  >
                    <Continue
                      ref={continueRef}
                      checkAt={area === "checks" ? checkAt : null}
                      fileAt={area === "footFiles" ? fileAt : null}
                      checkClassName={styles.checkOn}
                      after={shown.run.after || null}
                      onSend={(text, files, after) => {
                        // a tm command ("/restart", `/exec ls`) is run on the run's machine, not said to Claude
                        if (isTmCommand(text)) return continueCommand(shown.machine, text);
                        stick.current = true; // what comes of it is followed
                        return onContinue(shown.run, text, files, after);
                      }}
                    />
                  </div>
                )}
                {/* under a command shown: the next command on its machine */}
                {(shown?.kind === "command" || shown?.kind === "refused") && (
                  <div
                    className={styles.foot}
                    ref={footRef}
                    data-on={on("foot")}
                    onFocus={() => {
                      setArea("foot");
                      setMode("type");
                    }}
                    onBlur={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget)) leaveBox("foot");
                    }}
                  >
                    <Continue
                      ref={continueRef}
                      key={shown.machine}
                      withAfter={false}
                      withFiles={false}
                      placeholder={t("machines.commandHint", { name: shown.machine })}
                      label={t("machines.command", { name: shown.machine })}
                      onSend={(text) => continueCommand(shown.machine, text)}
                    />
                  </div>
                )}
                {/* under the machine's list, for a machine that runs Claude Code: a prompt for this machine alone */}
                {sel && !shown && sel.linked && sel.runner && onRun && (
                  <div
                    className={styles.foot}
                    ref={footRef}
                    data-on={on("foot")}
                    onFocus={() => {
                      setArea("foot");
                      setMode("type");
                    }}
                    onBlur={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget)) leaveBox("foot");
                    }}
                  >
                    <Continue ref={continueRef} key={sel.name} withAfter={false} placeholder={t("machines.machinePromptHint", { name: sel.name })} label={t("machines.machinePrompt", { name: sel.name })} onSend={runOnSel} />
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
      <ConfirmModal
        isOpen={!!removing}
        title={t("machines.removeRunTitle")}
        message={removing ? t("machines.removeRunConfirm", { name: about(removing).label, when: formatDateTime(removing.at) }) : ""}
        busy={removeBusy}
        onCancel={() => setRemoving(null)}
        onConfirm={remove}
      />
    </>
  );
}
