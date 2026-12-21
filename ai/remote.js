// Runs of Claude Code on other machines, mirrored here for the browsers. On a server that receives
// pushes from taskmgrd (server/sync.js), a task of a pushed copy is run where its tasks, the source
// code and the claude login are: on the machine that pushed it, by its taskmgrd (ai/runner.js, with
// AI_RUNNER=1 in its .env). That runner keeps one connection open here (GET /api/sync/ai/commands in
// server/ai/ai.js) and gets the browsers' commands over it: run, prompt, continue, answer, stop, forget, tm (a tm command, whose output comes back as `tm` events),
// and three that are not about Claude Code, for the browser that is on that machine: open (a folder, in
// its file manager), code (a repository's source code, in its VS Code) and calendar (a new event in its Apple Calendar). Every taskmgrd keeps that
// connection, so those and tm reach a machine without AI_RUNNER=1 too (`linked`); the runs need it
// (`ai`, which the runner says of itself as it connects). What
// its runs do comes back as the events of its own session (ai/session.js: snapshot, run, item, delta,
// remove; POST /api/sync/ai/events, see receive) and is kept here, run by run, so the browsers see
// those runs as they see the runs of this machine: the same events (subscribe), the same shape
// (publicRun), plus `machine`, where the run is. A run asked for is `queued` here until the machine
// starts it (its own `run` event takes over) or refuses.
//
// Every command is acknowledged (an `ack` event carrying the command's id: ok, or the error to show);
// command() resolves on it, or rejects when the machine refuses, is not connected, or does not answer
// in time. The runs and the tm commands are kept on disk too (ai/store.js; the folders are given to
// configure), so a restart finds them again, those of a machine that is not connected included; each
// runner sends its runs again (its snapshot) when it connects, which brings them up to date.
const crypto = require('crypto');

const { PROMPT_FILE } = require('../utils/task');
const { FREE_KEY, TITLE_MAX } = require('./session');
const { TM_COMMANDS, TM_COMMANDS_WITH_ARG, parseTmCommand, tmCommandOf } = require('../utils/tmcommand');
const { createStore, recent } = require('./store');

const ACK_MS = 15 * 1000;   // how long a machine has to acknowledge a command
const CONTINUE_MS = 60 * 1000;  // going on with a run, or starting one with files: the files given with it are in the command
const CALENDAR_MS = 45 * 1000;  // a new event: Calendar is started and scripted first (utils/calendar.js)

const runs = new Map();        // id -> run: the machine's publicRun, items included, plus machine
const machines = new Map();    // machine -> { send(command), close(), since, ai, port }: the connection of its runner
const waiting = new Map();     // command id -> { machine, resolve, reject, timer }
const listeners = new Set();   // (event, data) => void, the browsers following the runs
const commands = new Map();    // id -> { id, machine, command, arg, startedAt, text, done, code }: the tm commands given, and what they printed
const COMMANDS_MAX = 50;             // how many tm commands are kept, the latest
const COMMAND_TEXT_MAX = 512 * 1024; // what is kept of what one printed, its end

const newId = () => crypto.randomBytes(6).toString('hex');

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

let runStore = null;       // where the runs are kept on disk (ai/store.js), once configured
let commandStore = null;   // and the tm commands

// `runsDir` and `commandsDir` are the folders the runs and the tm commands are kept in: those there
// are read, once. Of each machine, the runs kept are the ten latest and those of the last 48 hours; a
// run that was only asked for (queued) when the server stopped is dropped, its command went with it.
function configure({ runsDir, commandsDir }) {
  if (runsDir && !runStore) {
    runStore = createStore(runsDir);
    const list = runStore.load().filter(r => r.machine && r.task && typeof r.startedAt === 'number');
    const byMachine = new Map();
    for (const r of list) byMachine.set(r.machine, [...(byMachine.get(r.machine) || []), r]);
    const kept = new Set([...byMachine.values()].flatMap(rs => recent(rs.filter(r => r.status !== 'queued'), r => r.endedAt || r.startedAt)));
    for (const r of list.sort((a, b) => a.startedAt - b.startedAt)) {
      if (!kept.has(r)) runStore.remove(r.id);
      else if (!runs.has(r.id)) runs.set(r.id, { ...r, items: Array.isArray(r.items) ? r.items : [] });
    }
  }
  if (commandsDir && !commandStore) {
    commandStore = createStore(commandsDir);
    const list = commandStore.load().filter(c => c.machine && typeof c.startedAt === 'number');
    for (const c of list.sort((a, b) => a.startedAt - b.startedAt)) if (!commands.has(c.id)) keepCommand(c);
  }
}

// Every event tells the disk too: a run's state is written at once, its transcript and what a
// command prints within a moment.
function keep(event, data) {
  if (!data) return;
  if (event === 'command') {
    const c = commands.get(data.id);
    if (commandStore && c) commandStore.later(c.id, () => (commands.get(c.id) === c ? c : null));
    return;
  }
  if (!runStore) return;
  if (event === 'remove') return runStore.remove(data.run);
  const id = event === 'run' ? data.id : data.run;
  const get = () => runs.get(id) || null;
  if (event === 'run') runStore.save(id, get);
  else runStore.later(id, get);
}

function emit(event, data) {
  keep(event, data);
  for (const fn of listeners) {
    try { fn(event, data); } catch (e) { /* a dead listener is removed on close */ }
  }
}

// Follow the runs: fn(event, data) gets every event, as session.subscribe does for the local runs.
function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// A run as the browser sees it; with its transcript when `withItems`.
function publicRun(run, withItems = false) {
  const { items, ...rest } = run;
  return withItems ? { ...rest, items } : rest;
}

function listRuns(withItems = false) {
  return [...runs.values()].map(r => publicRun(r, withItems));
}

const has = (id) => runs.has(id);

function getRun(id) {
  const run = runs.get(id);
  if (!run) throw httpError(404, 'No such run.');
  return run;
}

const notConnected = (machine) => httpError(409, `Claude Code runs on ${machine}, which is not connected: start taskmgrd there with AI_RUNNER=1 in its .env.`);
const notLinked = (machine) => httpError(409, `${machine} is not connected: start taskmgrd there.`);

// Whether the runner of `machine` is connected and runs Claude Code (and so can be given a run).
const isConnected = (machine) => !!machines.get(machine)?.ai;

// Whether the taskmgrd of `machine` is connected at all (and so can be given a tm command, a folder
// to open or a new event).
const isLinked = (machine) => machines.has(machine);

// The machines whose taskmgrd is connected now, by name: [{ name, since, ai, port }], `since` when
// (ms) it connected, `ai` whether it runs Claude Code and `port` the port of the web UI there (null
// when not said).
const connected = () => [...machines].map(([name, c]) => ({ name, since: c.since, ai: c.ai, port: c.port })).sort((a, b) => a.name.localeCompare(b.name));

// The runner of `machine` has connected: `send(command)` writes a command to it, `close()` ends the
// connection; `ai` is whether it runs Claude Code (AI_RUNNER=1 there) and `port` the port of the web
// UI on that machine, which a browser there is found by (see src/utils/here.js). Returns the way to
// say it is gone. A second connection of the same machine replaces the first, which is closed.
function connect(machine, send, close, { ai = true, port = null } = {}) {
  const old = machines.get(machine);
  if (old) {
    machines.delete(machine);
    try { old.close(); } catch (e) { /* already gone */ }
  }
  const conn = { send, close, since: Date.now(), ai, port };
  machines.set(machine, conn);
  return () => {
    if (machines.get(machine) !== conn) return;  // replaced meanwhile
    machines.delete(machine);
    for (const [id, w] of [...waiting]) {
      if (w.machine !== machine) continue;
      clearTimeout(w.timer);
      waiting.delete(id);
      w.reject(httpError(502, `${machine} disconnected.`));
    }
    // A run asked for that the machine never said it started: gone with the connection. (Should it
    // have started after all, its next snapshot brings the run back as it is.)
    for (const r of runs.values()) {
      if (r.machine === machine && r.status === 'queued') fail(r, `${machine} disconnected before starting the run.`);
    }
  };
}

// Give `machine` a command; resolves on its ack, rejects with the error it answers, or when it is not
// connected or does not answer within `timeout`.
function command(machine, cmd, timeout = ACK_MS) {
  const conn = machines.get(machine);
  if (!conn) return Promise.reject(notLinked(machine));
  const id = newId();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(httpError(504, `${machine} did not answer in time.`));
    }, timeout);
    waiting.set(id, { machine, resolve, reject, timer });
    try {
      conn.send({ id, ...cmd });
    } catch (e) {
      clearTimeout(timer);
      waiting.delete(id);
      reject(httpError(502, `Cannot reach ${machine}: ${e.message}`));
    }
  });
}

function ack(machine, data) {
  const w = waiting.get(data?.id);
  if (!w || w.machine !== machine) return;
  clearTimeout(w.timer);
  waiting.delete(data.id);
  if (data.ok) w.resolve(data);
  else w.reject(httpError(data.status || 502, data.error || `${machine} refused.`));
}

// A queued run that will not start: failed, with the reason in its transcript.
function fail(run, error) {
  run.status = 'failed';
  run.endedAt = Date.now();
  run.error = error;
  const i = run.items.length;
  run.items.push({ type: 'error', message: error });
  emit('item', { run: run.id, i, item: run.items[i] });
  emit('run', publicRun(run));
}

// Ask `machine` to run Claude Code on the task: the run is here as `queued`, under the id the machine
// will give it, until the machine starts it (its `run` event takes over) or refuses (then it is
// forgotten and the refusal thrown). `task` is { work, repository, rel, id, title, key } as the
// browser names the task, `taskDir` the copy's folder here, `files` the task's text files as they
// are here ({ "task.txt": text, "prompt.txt": text | null }), written there before the run, and
// `after` what Claude is told to do with its changes once done ("branch", "push", "pr", joined by commas, or null; see ai/task.js afterOf).
// `window` false asks the machine to open no terminal window for the run (asked by a browser on that
// very machine, see server/ai/ai.js), as does `window` in startPrompt. `given` ([{ name, data: Buffer }])
// are the files given with the run (dropped under the prompt), which go to the machine in the
// command (base64), to be written into the run's record folder there. `model` is the model claude is
// run with there (null: its default; see session.startRun).
async function startRun({ machine, task, taskDir, files, after = null, model = null, window = true, given = [] }) {
  if (!isConnected(machine)) throw notConnected(machine);
  for (const r of runs.values()) {
    if (r.task.key === task.key && (r.status === 'running' || r.status === 'queued')) throw httpError(409, 'Claude Code is already running on this task.');
  }
  const id = newId();
  const sent = given.map(f => ({ name: f.name, data: f.data.toString('base64') }));
  return queue({ id, machine, task, taskDir, after, use: model, files }, { type: 'run', run: id, work: task.work, repository: task.repository, rel: task.rel, files, after, ...(model ? { model } : {}), ...(sent.length ? { given: sent } : {}), ...(window ? {} : { window: false }) }, sent.length ? CONTINUE_MS : ACK_MS);
}

// Ask `machine` to run Claude Code with `prompt` as it is, on no task, in its user's home folder (the
// web UI's Machines dialog; see session.startPrompt, whose run this one is shaped as while queued).
// With `work` (and `repository`), the prompt runs in that space's folder there instead (the new task
// dialog's Execute), under `title`, with `after` what its text ends with.
// `given` and `model` as in startRun: the files given with the prompt, written into the run's own
// folder there, and the model it is run with.
async function startPrompt({ machine, prompt, title = '', work = '', repository = '', after = null, model = null, window = true, given = [] }) {
  if (!isConnected(machine)) throw notConnected(machine);
  const text = String(prompt || '').trim();
  if (!text) throw httpError(400, 'Missing prompt.');
  const id = newId();
  const first = String(title || '').trim() || text.split(/\r?\n/)[0].trim();
  const task = { work, repository, rel: '', id: '', title: first.length > TITLE_MAX ? `${first.slice(0, TITLE_MAX)}...` : first, key: `${FREE_KEY}${id}`, free: true };
  const sent = given.map(f => ({ name: f.name, data: f.data.toString('base64') }));
  return queue({ id, machine, task, taskDir: null, after, use: model, files: { [PROMPT_FILE]: text } }, { type: 'prompt', run: id, prompt: text, ...(work ? { work, repository, title: first, after } : {}), ...(model ? { model } : {}), ...(sent.length ? { given: sent } : {}), ...(window ? {} : { window: false }) }, sent.length ? CONTINUE_MS : ACK_MS);
}

// A run asked of its machine with `cmd`: here as `queued` until the machine starts it, forgotten when
// it refuses (the refusal is thrown). `init` is { id, machine, task, taskDir, after, files }.
async function queue(init, cmd, timeout = ACK_MS) {
  const { machine } = init;
  const run = {
    ...init,
    cwd: null,
    command: null,
    status: 'queued',
    startedAt: Date.now(),
    endedAt: null,
    error: null,
    pending: null,
    model: null,
    sessionId: null,
    cost: null,
    billed: false,
    items: []
  };
  runs.set(run.id, run);
  emit('run', publicRun(run));
  try {
    await command(machine, cmd, timeout);
  } catch (e) {
    if (runs.get(run.id) === run && run.status === 'queued') {
      runs.delete(run.id);
      emit('remove', { run: run.id });
    }
    throw e;
  }
  return runs.get(run.id) || run;
}

// The browser's answer to the run's pending question, passed on to the machine (see session.answerRun).
async function answerRun(id, pendingId, body) {
  const run = getRun(id);
  if (!run.pending || run.pending.id !== pendingId) throw httpError(409, 'That question is not waiting for an answer any more.');
  await command(run.machine, { type: 'answer', run: id, pending: pendingId, body });
  return runs.get(id) || run;
}

// Go on with a run that is over, on its machine (see session.continueRun): `prompt` is the next
// message of its conversation, `files` ([{ name, data: Buffer }]) what was dropped with it, which
// go to the machine in the command (base64), to be written into the turn's folder there, and `after`
// what Claude does with its changes once done ("branch", "push", "pr", joined by commas, or null), `model` the model the turn is run with.
async function continueRun(id, prompt, files = [], after = null, model = null) {
  const run = getRun(id);
  if (run.status === 'queued') throw httpError(409, 'This run has not started yet.'); // running: the machine keeps the message for the next turn
  const sent = files.map(f => ({ name: f.name, data: f.data.toString('base64') }));
  await command(run.machine, { type: 'continue', run: id, prompt: String(prompt || ''), files: sent, after, ...(model ? { model } : {}) }, CONTINUE_MS);
  return runs.get(id) || run;
}

// Stop the run on its machine. A queued run the machine does not know of is just over.
async function stopRun(id) {
  const run = getRun(id);
  if (run.status !== 'running' && run.status !== 'queued') throw httpError(409, 'This run is over.');
  try {
    await command(run.machine, { type: 'stop', run: id });
  } catch (e) {
    if (!(e.status === 404 && run.status === 'queued')) throw e;
    run.status = 'stopped';
    run.endedAt = Date.now();
    emit('run', publicRun(run));
  }
  return runs.get(id) || run;
}

// Remove a run that is over (the Machine runs dialog's ×): the machine removes it from its own runs
// (session.removeRun), so its next snapshot does not bring it back, and it is gone here at once. A
// machine that is not connected, or whose tm is older and does not know the command, has it still:
// it is gone from here until that machine sends its runs again.
async function removeRun(id) {
  const run = getRun(id);
  if (run.status === 'running' || run.status === 'queued') throw httpError(409, 'This run is still going: stop it first.');
  if (isConnected(run.machine)) {
    try {
      await command(run.machine, { type: 'remove', run: id });
    } catch (e) {
      if (e.status !== 400 && e.status !== 404) throw e; // an older tm, or a run the machine has no more
    }
  }
  if (runs.get(id) === run) {
    runs.delete(id);
    emit('remove', { run: id });
  }
}

// Remove a tm command and what it printed (the Machine runs dialog's ×); one still going stays.
function removeCommand(id) {
  const c = commands.get(id);
  if (!c) throw httpError(404, 'No such command.');
  if (!c.done) throw httpError(409, 'This command is still going.');
  commands.delete(id);
  if (commandStore) commandStore.remove(id);
  for (const fn of listeners) {
    try { fn('commandRemove', { id }); } catch (e) { /* a dead listener is removed on close */ }
  }
}

// Have `machine` remove a run's record (see ai/record.js) from its task folder: the copy here is
// the machine's to push, so removing it here alone would not last. `task` is { work, repository, rel }.
function forgetRecord(machine, task, folder) {
  return command(machine, { type: 'forget', work: task.work, repository: task.repository, rel: task.rel, folder });
}

// The tm commands given to the machines, the latest COMMANDS_MAX, each with what it printed so far.
const listCommands = () => [...commands.values()].map(c => ({ ...c }));

// What the runner of `machine` tells of a tm command (see ai/runner.js): text it printed ({ id, text }),
// how it ended ({ id, done, code }), or the command whole ({ id, command, arg, startedAt, text, reset:
// true, done, code }, on connecting; it may be one this server has not heard of, given before it
// restarted). The browsers get it as a `command` event: { id, machine, command, arg, startedAt, text,
// reset, done, code }, `text` what to add to what they have, or, with `reset`, all of it, and `arg`
// the command's argument: the shell command of `tm exec`, '' for the others.
function tmOutput(machine, data) {
  if (!data || typeof data.id !== 'string') return;
  let c = commands.get(data.id);
  if (c && c.machine !== machine) return;
  if (!c) {
    const parsed = tmCommandOf(data.command, data.arg);
    if (!parsed) return;
    c = { id: data.id, machine, command: parsed.name, arg: parsed.arg, startedAt: Number(data.startedAt) || Date.now(), text: '', done: false, code: null };
    keepCommand(c);
  }
  const text = typeof data.text === 'string' ? data.text : '';
  if (data.reset) c.text = '';
  c.text = (c.text + text).slice(-COMMAND_TEXT_MAX);
  if (data.done) {
    c.done = true;
    c.code = data.code === undefined ? null : data.code;
  }
  emit('command', { id: c.id, machine, command: c.command, arg: c.arg || '', startedAt: c.startedAt, text, reset: !!data.reset, done: c.done, code: c.code });
}

function keepCommand(c) {
  commands.set(c.id, c);
  for (const id of commands.keys()) {
    if (commands.size <= COMMANDS_MAX) break;
    commands.delete(id);
    if (commandStore) commandStore.remove(id);
  }
}

// Have `machine` run a tm command (`text`: "/restart" or "restart", one of TM_COMMANDS, no arguments
// but for `/exec "ls -la"`, whose argument is the shell command to run there) in a process of its own
// (see utils/tmcommand.js). Resolves to the command as it is kept here ({ id, machine, command, arg,
// startedAt, text, done, code }) once the machine has started it: what it prints and how it ends
// come as `command` events (see tmOutput; a machine whose tm is older sends none), are in the
// machine's logs/command.log too, and a restart shows as its runner connecting again.
async function tmCommand(machine, text) {
  const parsed = parseTmCommand(text);
  if (!parsed) {
    const typed = String(text || '').trim();
    const name = typed.replace(/^\//, '').split(/\s+/)[0].toLowerCase();
    const why = TM_COMMANDS_WITH_ARG.includes(name) ? `/${name} needs a command to run: /${name} "ls -la".`
      : TM_COMMANDS.includes(name) ? `/${name} takes no argument.`
        : `One of: ${TM_COMMANDS.map(c => `/${c}`).join(', ')}.`;
    throw httpError(400, `Not a tm command that can be run on a machine: ${typed || '(empty)'}. ${why}`);
  }
  const { name, arg } = parsed;
  const c = { id: newId(), machine, command: name, arg, startedAt: Date.now(), text: '', done: false, code: null };
  keepCommand(c);
  try {
    await command(machine, { type: 'tm', command: name, arg, run: c.id });
  } catch (e) {
    commands.delete(c.id);
    throw e;
  }
  emit('command', { ...c, reset: true });
  return { ...c };
}

// Have `machine` open a folder in its file manager (Finder, Explorer), for the browser that is on it:
// the task at `rel` of the space as it is there, or, without `rel`, the folder the tree shows for the
// space (a work's tasks folder, a repository's source code, else its tasks). `task` is { work,
// repository, rel? }: the machine finds the folder itself, so nothing but a folder of its own
// taskmgr.json can be opened.
function openFolder(machine, task) {
  return command(machine, { type: 'open', work: task.work, repository: task.repository || '', rel: task.rel || '' });
}

// Have `machine` open the source code of a repository in VS Code, for the browser that is on it: the
// `source_path` the repository has there, in its own taskmgr.json (refused when it has none).
function openCode(machine, { work, repository }) {
  return command(machine, { type: 'code', work, repository });
}

// Have `machine` (a Mac) make an event named `title` on the day `date` ("YYYY-MM-DD") in its Apple
// Calendar and bring it to the front, open (utils/calendar.js); with `until` (a later day), an
// event of whole days, from `date` through it. Resolves once it is there.
function newEvent(machine, date, title, until) {
  return command(machine, { type: 'calendar', date, title, ...(until ? { until } : {}) }, CALENDAR_MS);
}

// A run as the machine tells it (its publicRun, items included in a snapshot), kept as this machine's.
function upsert(machine, pub) {
  if (!pub || typeof pub.id !== 'string') return;
  const old = runs.get(pub.id);
  if (old && old.machine !== machine) return;
  const run = { ...old, ...pub, machine, items: Array.isArray(pub.items) ? pub.items : old ? old.items : [] };
  runs.set(run.id, run);
  emit('run', publicRun(run));
  // The transcript whole, item by item: a browser that has the run keeps its items on a `run` event.
  if (Array.isArray(pub.items)) pub.items.forEach((item, i) => emit('item', { run: run.id, i, item }));
}

// Every run of the machine, as it connects: the runs it no longer has are dropped (a queued one is
// kept: its command may still be on its way), the others brought up to date.
function snapshot(machine, list) {
  const ids = new Set(list.map(r => r && r.id));
  for (const r of [...runs.values()]) {
    if (r.machine === machine && r.status !== 'queued' && !ids.has(r.id)) {
      runs.delete(r.id);
      emit('remove', { run: r.id });
    }
  }
  for (const r of list) upsert(machine, r);
}

// What the runner of `machine` sends: the events of its session, in order, and its acks.
function receive(machine, events) {
  for (const ev of events) {
    const { event, data } = ev || {};
    switch (event) {
      case 'snapshot':
        snapshot(machine, Array.isArray(data?.runs) ? data.runs : []);
        break;
      case 'run':
        upsert(machine, data);
        break;
      case 'item': {
        const r = runs.get(data?.run);
        if (!r || r.machine !== machine || !Number.isInteger(data.i) || data.i < 0) break;
        r.items[data.i] = data.item;
        emit('item', data);
        break;
      }
      case 'delta': {
        const r = runs.get(data?.run);
        const it = r && r.machine === machine ? r.items[data.i] : null;
        if (!it) break;
        it.text = (it.text || '') + String(data.text || '');
        emit('delta', data);
        break;
      }
      case 'remove': {
        const r = runs.get(data?.run);
        if (!r || r.machine !== machine) break;
        runs.delete(r.id);
        emit('remove', { run: r.id });
        break;
      }
      case 'tm':
        tmOutput(machine, data);
        break;
      case 'ack':
        ack(machine, data);
        break;
      default:
        break;
    }
  }
}

module.exports = { configure, subscribe, listRuns, publicRun, has, isConnected, isLinked, connected, connect, receive, startRun, startPrompt, continueRun, answerRun, stopRun, removeRun, removeCommand, forgetRecord, tmCommand, listCommands, openFolder, openCode, newEvent };
