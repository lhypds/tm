import { useTranslation } from "react-i18next";
import { useEffect, useMemo, useRef, useState } from "react";
import { Modal, TextArea, Checkbox, showToast } from "@ui";
import MachineDot from "@components/MachineDot";
import ConfirmModal from "@components/ConfirmModal";
import { StopIcon, XIcon } from "@components/icons";
import { formatDateTime } from "@utils/task";
import { useHere, findHere } from "@utils/here";
import * as api from "../api";
import { duration } from "../duration";
import { isGoing, isMachineRun } from "../useRuns";
import styles from "./machines.module.css";

const REFRESH_MS = 5000; // how often the machines are asked for while the dialog is open
// The tm commands a machine can be given, typed as "/restart" (TM_COMMANDS in utils/tmcommand.js).
const COMMANDS = ["restart", "start", "stop", "push", "pull", "status"];
const PICKED_KEY = "machines.picked"; // the names of the machines ticked, kept for the next time
const SHOWN_MAX = 30; // how many commands the result area keeps, the latest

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

// The machines Claude Code can be run on from here, opened from the header: the machines that sync
// with this server (GET /api/ai/machines, asked again every few seconds while open), each with its
// dot, a tick to pick it once its taskmgrd is connected (for a prompt it has to run Claude Code too,
// AI_RUNNER=1 there: a machine that does not takes the / commands only, and says so),
// and, on the right side, the runs started from here that are still going: when, what was asked and how it
// goes, a click showing the run (onOpenRun(run)), a stop button at the right end (onStop(run)). Above
// them the prompt, which enter runs (⌘ / ctrl + enter, or shift + enter, makes a new line; there is no run button): it starts Claude Code with that prompt on every machine ticked
// (onRun(machine, prompt), resolving to the run, or null when refused), on no task, in the home folder
// there. One machine started: its run is shown at once. Once run, the
// prompt is emptied and stays as its placeholder (tab brings it back as text). `runs` is every run
// the server has, by id (see useRuns); the ones of this dialog are those started from here (see
// isMachineRun: on no task and in no space; a prompt run in a space, from the new task dialog's
// Execute, is the playlist's), and only while they go: one over leaves the list.
//
// A prompt that starts with "/" is a tm command, not a prompt for Claude: "/restart" runs `tm restart`
// on every machine ticked, as a prompt does (POST /api/ai/machine/command; each
// machine starts it in a process of its own, so a restart of the daemon that got the command goes
// through). While only "/" and the start of a name are typed, the commands that fit are listed
// under the first line (↑ / ↓ move, enter or tab takes one, a click too).
//
// The dialog: the prompt in the first row, and under it two sides. On the left
// the machines, each with its tick (what the prompt runs on), its dot and "running" while something
// of it goes; a click on one picks it (the first one to begin with). On the right the one picked:
// its name and how it is in words (in touch since when, / commands only), its Claude runs still
// going, and what each tm command given it prints as it prints it, as the terminal there does: a line
// saying when and what (`$ tm restart`) with how it goes at its right end (running, done, failed
// with its exit code, or what the machine answered when it refused), then the output. `commands` is
// every tm command the server has, by id, with its output so far (see useRuns); the right side shows
// those given from this dialog since the page was loaded, oldest first, and follows the end while
// it is scrolled to the end. A command run on machines the one picked is not among picks the first
// of them. A machine whose tm is older sends no output: its command stays "running".
//
// The machine this computer is (see @utils/here: found by itself, where the browser lets the page
// ask) says so beside its name, "this device": its folders are opened on it. A machine that is not
// in touch has a cross at the right end of its row, which forgets it once confirmed (DELETE
// /api/ai/machines/<name>): gone for good, it would stay in the list otherwise. onForget(name) then
// tells the page, whose tree named the machine beside the folders it synced.
export default function MachinesModal({ isOpen, runs, commands, onRun, onOpenRun, onStop, onForget, onClose }) {
  const { t } = useTranslation();
  const [machines, setMachines] = useState(null); // null until first answered
  const [error, setError] = useState("");
  const [prompt, setPrompt] = useState("");
  const [sent, setSent] = useState(null); // the prompt as it was last run: the placeholder of the emptied box, tab brings it back
  const [picked, setPicked] = useState(readPicked); // names; null: nothing chosen yet, a lone machine is
  const [busy, setBusy] = useState(false);
  const promptRef = useRef(null);
  const [menu, setMenu] = useState({ off: false, index: 0 }); // the commands listed under "/": put away, and the one the keys are on
  const here = useHere();
  const [forgetting, setForgetting] = useState(null); // the name of the machine asked to be forgotten
  const [forgetBusy, setForgetBusy] = useState(false);
  const loadRef = useRef(null);
  const [selected, setSelected] = useState(null); // the name of the machine whose runs the right side shows
  const [shown, setShown] = useState([]); // the commands given here: { key, machine, command, at, id } or { ..., error }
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
  const toggle = (m, on) => {
    const next = [...new Set([...(picked || chosen.map((x) => x.name)).filter((n) => n !== m.name), ...(on ? [m.name] : [])])];
    setPicked(next);
    try {
      localStorage.setItem(PICKED_KEY, JSON.stringify(next));
    } catch (e) {
      /* not kept, then */
    }
  };

  // The runs started from here still going, newest first, by machine.
  const runsOf = useMemo(() => {
    const by = {};
    for (const r of Object.values(runs || {})) {
      if (!isMachineRun(r) || !r.machine || !isGoing(r)) continue;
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
  // What was just run shows: the machine picked stays when it is one of those run on, else the first of them.
  const showOneOf = (names) => {
    if (names.length && !names.includes(selName)) setSelected(names[0]);
  };
  const runCommand = async () => {
    const command = prompt.trim();
    const at = Date.now();
    const results = await Promise.all(
      targets.map((m) =>
        api.runMachineCommand(m.name, command).then(
          (d) => ({ key: d.id || `${at}.${m.name}`, machine: m.name, command: `tm ${d.command}`, at, id: d.id }),
          (e) => ({ key: `${at}.${m.name}`, machine: m.name, command, at, error: e.message }),
        ),
      ),
    );
    if (results.some((r) => !r.error)) ran();
    stick.current = true; // what was just run is shown, wherever the area was
    setShown((list) => [...list, ...results].slice(-SHOWN_MAX));
    showOneOf(results.map((r) => r.machine));
  };
  // The machine picked in the list (a click on its row), whose runs the right side shows: the first
  // one until one is picked, or when the one picked is gone.
  const sel = (machines || []).find((m) => m.name === selected) || (machines || [])[0] || null;
  const selName = sel ? sel.name : null;
  const selRuns = (selName && runsOf[selName]) || [];
  const selShown = shown.filter((s) => s.machine === selName);
  const isGoingCommand = (s) => !s.error && !commands?.[s.id]?.done;
  const isBusy = (name) => (runsOf[name] || []).length > 0 || shown.some((s) => s.machine === name && isGoingCommand(s));
  // How the machine is, said in words: in touch or not and since when (as its dot's tip says), and
  // what it can be given.
  const statusOf = (m) => {
    const when = m.seenAt ? formatDateTime(m.seenAt) : "";
    const seen = m.online ? t("tree.machineOnline", { when }) : m.seenAt ? t("tree.machineOffline", { when }) : t("tree.machineUnknown");
    return [seen, m.linked && !m.runner ? t("machines.commandsOnly") : ""].filter(Boolean).join(" · ");
  };
  const shownText = selShown.map((s) => commands?.[s.id]?.text?.length || 0).join();
  useEffect(() => {
    const el = outRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [selName, selShown.length, shownText, isOpen]);
  const commandState = (s) => {
    const c = commands?.[s.id];
    if (s.error) return { text: s.error, bad: true };
    if (!c?.done) return { text: t("ai.running") };
    if (c.code === 0) return { text: t("machines.commandDone") };
    if (c.code === null || c.code === undefined) return { text: t("machines.commandLost"), bad: true };
    return { text: t("machines.commandFailed", { code: c.code }), bad: true };
  };
  // The commands that fit what is typed, while it is only "/" and the start of a name.
  const typed = /^\/[a-z]*$/i.test(prompt) ? prompt.slice(1).toLowerCase() : null;
  const options = typed === null || menu.off ? [] : COMMANDS.filter((c) => c.startsWith(typed) && c !== typed);
  const optionIndex = Math.min(menu.index, options.length - 1);
  const take = (c) => {
    setPrompt(`/${c}`);
    setMenu({ off: true, index: 0 });
    promptRef.current?.focus();
  };
  // esc empties the box first (the list of commands goes with it); in an empty box it closes the dialog.
  const clear = () => {
    setPrompt("");
    setMenu({ off: false, index: 0 });
  };
  const run = async () => {
    if (!canRun) return;
    setBusy(true);
    try {
      if (isCommand) return await runCommand();
      const started = (await Promise.all(targets.map((m) => onRun(m.name, prompt)))).filter(Boolean);
      if (started.length) ran();
      showOneOf(started.map((r) => r.machine).filter(Boolean));
      if (started.length === 1) onOpenRun(started[0]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Modal isOpen={isOpen} onClose={onClose} title={t("machines.runTitle")} className={styles.modal} onEscape={prompt ? clear : undefined}>
        <div className={styles.body}>
          <div className={styles.top}>
            <div className={styles.promptWrap}>
              <TextArea
                ref={promptRef}
                value={prompt}
                className={styles.prompt}
                placeholder={sent || t("machines.promptHint")}
                minHeight={40}
                aria-label={t("machines.prompt")}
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
          {machines?.length === 0 && <div className={`muted ${styles.hint}`}>{t("machines.none")}</div>}

          {machines?.length > 0 && (
            <div className={styles.panes}>
              <ul className={styles.machines}>
                {machines.map((m) => (
                  <li key={m.name} className={styles.machine} data-ready={!!m.linked} data-selected={m.name === selName} onClick={() => setSelected(m.name)}>
                    <Checkbox checked={isPicked(m)} disabled={!m.linked} onChange={(on) => toggle(m, on)}>
                      <span className={styles.name}>{m.name}</span>
                    </Checkbox>
                    <MachineDot machine={m} />
                    {m.name === here && <span className={`muted ${styles.note}`}>{t("machines.here")}</span>}
                    {isBusy(m.name) && <span className={`muted ${styles.busy}`}>{t("ai.running")}</span>}
                    {!m.linked && !m.online && (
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
                  </li>
                ))}
              </ul>

              <div className={styles.right}>
                {sel && (
                  <div className={styles.rightHead}>
                    <span className={styles.rightName}>{sel.name}</span>
                    <span className={`muted ${styles.rightStatus}`}>{statusOf(sel)}</span>
                  </div>
                )}
                <div
                  ref={outRef}
                  className={styles.output}
                  tabIndex={-1}
                  aria-label={t("machines.output")}
                  onScroll={(e) => {
                    const el = e.currentTarget;
                    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
                  }}
                >
                  {selRuns.map((r) => (
                    <div key={r.id} className={styles.run}>
                      <span className={`muted ${styles.when}`}>{formatDateTime(r.startedAt)}</span>
                      <button
                        type="button"
                        className={styles.runTitle}
                        tabIndex={-1}
                        onClick={(e) => {
                          e.currentTarget.blur();
                          onOpenRun(r);
                        }}
                        title={r.task.title}
                      >
                        {r.task.title}
                      </button>
                      <span className={`muted ${styles.state}`} data-pending={!!r.pending} title={r.error || ""}>
                        {stateOf(r)}
                      </span>
                      <button type="button" className={styles.stop} tabIndex={-1} onClick={() => onStop(r)} title={t("ai.stop")} aria-label={t("ai.stop")}>
                        <StopIcon />
                      </button>
                    </div>
                  ))}
                  {selRuns.length === 0 && selShown.length === 0 && <div className={styles.outputHint}>{t("machines.outputHint")}</div>}
                  {selShown.map((s) => {
                    const state = commandState(s);
                    const text = plain(commands?.[s.id]?.text);
                    return (
                      <div key={s.key} className={styles.entry}>
                        <div className={styles.entryHead}>
                          <span className={styles.entryWhen}>{formatDateTime(s.at)}</span>
                          <span className={styles.entryCommand}>$ {s.command}</span>
                          <span className={styles.entryState} data-bad={!!state.bad} data-going={isGoingCommand(s)}>
                            {state.text}
                          </span>
                        </div>
                        {text && <pre className={styles.entryText}>{text}</pre>}
                      </div>
                    );
                  })}
                </div>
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
