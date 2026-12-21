import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { showToast } from "@ui";
import * as api from "./api";

// Whether a run is still going: running, or queued on its machine.
export const isGoing = (r) => !!r && (r.status === "running" || r.status === "queued");

// Whether a run is a prompt run on a machine itself, on no task and in no space (the Machine runs
// dialog's prompt; ai/session.js startPrompt: `task.free` with no work). A prompt run in a space, on
// no task either (the new task dialog's Execute), has a work, and is not.
export const isMachineRun = (r) => !!r?.task?.free && !r.task.work;

// The runs of Claude Code (see ai/session.js), followed live over the server's event stream for as
// long as the page is open: `runs` is every run the server has, by id, each with its transcript
// (`items`) and its `pending` question. runFor(task) is the latest run of a task of the list (by
// its space and rel), start / answer / goOn / stop act on one (an error shows as a toast); start(task, after,
// machine, files) takes what Claude should do with its changes once done ("branch", "push", "pr", joined by commas, or null, see
// api.startRun), for a folder two machines sync, the one to run on (null: the server picks), and the
// Files given with the run (dropped under the prompt), which are sent first.
// startOn(machine, prompt) starts a run on no task, on a machine (the Machines dialog);
// startIn(space, { prompt, text, after }) one in a space, on no task either (the new task dialog's Execute).
// `commands` is the tm commands given to the machines (the Machines dialog's "/restart", or `/exec
// "ls -la"`), by id: { id, machine, command, arg, startedAt, text, done, code }, `arg` the shell
// command of an /exec ('' for the others) and `text` what the command printed so far.
// `going` is the runs still going (running or queued), oldest first: the header's Machine runs
// button has a dot while there is one (the dialog lists every run, under its machine).
// onAsk(run) is called when a run gets a question for the user, whatever task is shown; onEnd(run)
// when a run seen going here is over (done, failed or stopped; not for one found over already).
export default function useRuns({ onAsk, onEnd } = {}) {
  const [runs, setRuns] = useState({});
  const [commands, setCommands] = useState({});
  const askRef = useRef(onAsk);
  askRef.current = onAsk;
  const endRef = useRef(onEnd);
  endRef.current = onEnd;
  const asked = useRef(new Set()); // the ids of the questions onAsk was called for, each once
  const going = useRef(new Set()); // the ids of the runs seen going (running or queued), for onEnd

  useEffect(() => {
    const es = new EventSource(api.runEventsUrl);
    const parse = (e) => JSON.parse(e.data);
    // The server's state, whole: on connecting, and again after a reconnection (the browser's own).
    es.addEventListener("snapshot", (e) => {
      const { runs: list, commands: given = [] } = parse(e);
      setCommands(Object.fromEntries(given.map((c) => [c.id, c])));
      going.current = new Set(list.filter(isGoing).map((r) => r.id));
      setRuns(Object.fromEntries(list.map((r) => [r.id, r])));
    });
    es.addEventListener("run", (e) => {
      const r = parse(e);
      if (r.pending && !asked.current.has(r.pending.id)) {
        asked.current.add(r.pending.id);
        askRef.current?.(r);
      }
      if (isGoing(r)) going.current.add(r.id);
      else if (going.current.delete(r.id)) endRef.current?.(r);
      setRuns((prev) => ({ ...prev, [r.id]: { ...prev[r.id], ...r, items: prev[r.id]?.items || r.items || [] } }));
    });
    es.addEventListener("item", (e) => {
      const { run, i, item } = parse(e);
      setRuns((prev) => {
        const old = prev[run];
        if (!old) return prev;
        const items = old.items.slice();
        items[i] = item;
        return { ...prev, [run]: { ...old, items } };
      });
    });
    es.addEventListener("delta", (e) => {
      const { run, i, text } = parse(e);
      setRuns((prev) => {
        const old = prev[run];
        const it = old?.items[i];
        if (!it) return prev;
        const items = old.items.slice();
        items[i] = { ...it, text: (it.text || "") + text };
        return { ...prev, [run]: { ...old, items } };
      });
    });
    es.addEventListener("command", (e) => {
      const { text = "", reset, ...c } = parse(e);
      setCommands((prev) => ({ ...prev, [c.id]: { ...prev[c.id], ...c, text: reset ? text : (prev[c.id]?.text || "") + text } }));
    });
    es.addEventListener("commandRemove", (e) => {
      const { id } = parse(e);
      setCommands((prev) => {
        if (!prev[id]) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    });
    es.addEventListener("remove", (e) => {
      const { run } = parse(e);
      going.current.delete(run);
      setRuns((prev) => {
        if (!prev[run]) return prev;
        const next = { ...prev };
        delete next[run];
        return next;
      });
    });
    return () => es.close();
  }, []);

  const runFor = useCallback(
    (task) => {
      if (!task?.space) return null;
      const key = `${task.space.work}/${task.space.repository || ""}/${task.rel}`;
      let latest = null;
      for (const r of Object.values(runs)) {
        if (r.task.key === key && (!latest || r.startedAt > latest.startedAt)) latest = r;
      }
      return latest;
    },
    [runs],
  );

  const put = (run) => setRuns((prev) => ({ ...prev, [run.id]: { ...prev[run.id], ...run, items: run.items || prev[run.id]?.items || [] } }));
  const failed = (e) => showToast(e.message, 4000, "bottom", "error");

  const start = useCallback(async (task, after = null, machine = null, files = []) => {
    try {
      const keys = [];
      for (const f of files) keys.push((await api.uploadPromptFile(f)).key);
      put((await api.startRun(task.space, task.rel, after, machine, keys)).run);
      return true;
    } catch (e) {
      failed(e);
      return false;
    }
  }, []);

  // Start Claude Code on a machine with a prompt, on no task (see MachinesModal): the run, or null
  // when refused.
  // `files` are the keys of the files given with it, sent already (upload; one sending for all the
  // machines a prompt is run on).
  const startOn = useCallback(async (machine, prompt, files = []) => {
    try {
      const { run } = await api.startMachineRun(machine, prompt, files);
      put(run);
      return run;
    } catch (e) {
      failed(e);
      return null;
    }
  }, []);

  // Start Claude Code in a space with a prompt, on no task (see api.startSpacePrompt): the run, or
  // null when refused.
  const startIn = useCallback(async (space, body) => {
    try {
      const { run } = await api.startSpacePrompt(space, body);
      put(run);
      return run;
    } catch (e) {
      failed(e);
      return null;
    }
  }, []);

  // Send Files to give with a run on a machine (see startOn): their keys, or null when refused.
  const upload = useCallback(async (files) => {
    try {
      const keys = [];
      for (const f of files) keys.push((await api.uploadPromptFile(f)).key);
      return keys;
    } catch (e) {
      failed(e);
      return null;
    }
  }, []);

  const answer = useCallback(async (run, body) => {
    if (!run.pending) return false;
    try {
      put((await api.answerRun(run.id, run.pending.id, body)).run);
      return true;
    } catch (e) {
      failed(e);
      return false;
    }
  }, []);

  // Go on with a run that is over, `prompt` the next message of its conversation, `files` the Files
  // given with it, sent first (see api.continueRun, api.uploadRunFile), and `after` what Claude does
  // with its changes once this turn is done ("branch", "push", "pr", joined by commas, or null): whether it was taken.
  const goOn = useCallback(async (run, prompt, files = [], after = null) => {
    try {
      const keys = [];
      for (const f of files) keys.push((await api.uploadRunFile(run.id, f)).key);
      put((await api.continueRun(run.id, prompt, keys, after)).run);
      return true;
    } catch (e) {
      failed(e);
      return false;
    }
  }, []);

  const stop = useCallback(async (run) => {
    try {
      put((await api.stopRun(run.id)).run);
    } catch (e) {
      failed(e);
    }
  }, []);

  const goingRuns = useMemo(
    () =>
      Object.values(runs)
        .filter(isGoing)
        .sort((a, b) => a.startedAt - b.startedAt),
    [runs],
  );

  return { runs, commands, going: goingRuns, runFor, start, startOn, startIn, upload, answer, goOn, stop };
}
