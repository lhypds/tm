// Runs of Claude Code started from the web UI (the run button beside a task's prompt), through the
// Claude Agent SDK, which starts Claude Code itself: the user's claude login and settings apply as in
// the terminal, and the task gets the same first prompt as `tm run` (see ai/task.js).
//
// What the terminal would show goes into the run's transcript, a list of items the browser follows
// live (GET /api/ai/events in server/ai/ai.js streams them): Claude's text as it is written, the tools
// it calls with their results, and the questions it asks. What Claude would ask in the terminal is
// asked in the browser instead: a permission for a tool (file edits are allowed as they come,
// permissionMode acceptEdits; a command and the rest wait for an answer) and a question of Claude's
// own (AskUserQuestion). Each is the run's `pending` until the browser answers it (answerRun), and
// stopping the run (stopRun) refuses it.
//
// One run at a time per task. The runs are kept on disk, each in a file of its own (ai/store.js; the
// folder is `runsDir`, see configure), written as the run goes, so a restart finds them again: the
// ten latest that are over, and every one of the last 48 hours (see prune). A run that was going when
// the process stopped is `stopped` when it is read again: its claude went with the process. A run that is over is also written
// into the task folder, as .claude_<time>/ (see ai/record.js), which goes with the task wherever it is
// synced and is what the web UI shows of it from then on. What claude writes to stderr goes to logs/ai.log.
//
// A run need not be on a task: startPrompt runs a prompt typed in the web UI's Machines dialog as it
// is, in the home folder of this machine's user, to work on the machine itself. Such a run has no
// task folder, so it leaves no record: it is kept with the others only (see above).
//
// AI_PERMISSION_MODE in .env picks the permission mode of a run: acceptEdits unless set; `default`
// asks for edits too, `plan` has Claude plan first (the plan is asked about in the browser, as a
// permission for ExitPlanMode), `auto` lets a classifier decide, `bypassPermissions` asks nothing
// (`dontAsk` refuses instead). The allow rules of the user's and the repository's Claude settings
// apply in every mode, as in the terminal.
//
// Every run is started with Claude in Chrome (claude --chrome), so Claude can open pages in this
// machine's Chrome, with the logins it has there, when the extension is installed.
//
// A run that is over can be gone on with (continueRun): what is typed under it in the browser is the
// next message of its conversation, Claude Code started again on the same session (--resume). The
// run is running again, its transcript grows on after the message (an item of its own, `user`), and
// its record in the task folder is written anew once it is over again. Each such turn is a run under
// the run, with a folder of its own in the run's (ai/record.js beginTurn): the run's record in the
// task folder, or, for a run on no task, the folder the run is kept in (ai/store.js). What was typed
// is there, the files dropped with it (claude is told where they are, to read them), and, once the
// turn is over, its part of the transcript.
//
// The command line Claude Code is started with (its binary, as the SDK finds it, and the arguments the
// SDK gives it; the prompt goes over stdin, so it is not in it) is the run's `command`, for the
// browser to show: claude is started here (spawnClaude), as the SDK asks, to know it as it is.
const crypto = require('crypto');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { TASK_FILE, PROMPT_FILE, clearPrompt } = require('../utils/task');
const { appendLog } = require('../utils/logfile');
const { q, samePath, describeRun, afterOf, afterText, modelOf } = require('./task');
const record = require('./record');
const { createStore, recent } = require('./store');

const RESULT_MAX = 4000;       // characters of a tool result kept in the transcript
const SUMMARY_MAX = 4000;      // characters of a tool call's summary (a command, a plan, ...)
const STDERR_MAX = 2000;       // characters of what claude last wrote to stderr kept, to say why it failed
const TITLE_MAX = 80;          // characters of a prompt's first line kept as the title of its run
const FREE_KEY = '~prompt/';   // what the key of a run on no task begins with, then its id: no task's key does

// Tools that are a question to the user rather than a call: shown as what they ask (see ask).
const ASKED_TOOLS = ['AskUserQuestion', 'ExitPlanMode'];

const PERMISSION_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto'];
const DEFAULT_PERMISSION_MODE = 'acceptEdits';

function permissionMode() {
  const mode = String(process.env.AI_PERMISSION_MODE || '').trim();
  return PERMISSION_MODES.includes(mode) ? mode : DEFAULT_PERMISSION_MODE;
}

// The SDK is an ES module: loaded once, when the first run starts.
let sdk = null;
const loadSdk = () => (sdk ||= import('@anthropic-ai/claude-agent-sdk'));

const runs = new Map();        // id -> run, in the order started
const listeners = new Set();   // (event, data) => void, the browsers following the runs
let logFile = null;
let machine = os.hostname();   // this machine, as the records say where a run was (MACHINE_ID when there is one)

let store = null;              // where the runs are kept on disk (ai/store.js), once configured with a folder

// `runsDir` is the folder the runs are kept in (none: in memory only): those there are read, once.
function configure({ logFile: file, machine: name, runsDir = null }) {
  logFile = file;
  if (name) machine = name;
  if (runsDir && !store) {
    store = createStore(runsDir);
    restore();
  }
}

// What is kept of a run on disk: what tells it, and its transcript.
function stored(run) {
  const { id, key, task, cwd, taskDir, command, after, use, files, given, input, status, startedAt, endedAt, error, items, model, sessionId, cost, billed, folder } = run;
  return { id, key, task, cwd, taskDir, command, after, use, files, given, input, status, startedAt, endedAt, error, items, model, sessionId, cost, billed, folder };
}

// The runs kept on disk, read as the process starts, oldest first. One that was going is stopped: its
// claude went with the process that ran it. It can be gone on with as any run that is over.
function restore() {
  const list = store.load().filter(r => r.task && typeof r.startedAt === 'number' && !runs.has(r.id));
  for (const r of list.sort((a, b) => a.startedAt - b.startedAt)) {
    const was = r.status;
    const run = {
      ...r,
      items: Array.isArray(r.items) ? r.items : [],
      pending: null,
      abort: new AbortController(),
      text: null,
      done: null,
      over: null,
      turn: null,
      stderr: ''
    };
    if (was === 'running') {
      run.status = 'stopped';
      run.endedAt = run.endedAt || Date.now();
      run.error = 'tm was restarted while this ran.';
      run.items = run.items.map(it => ((it.type === 'permission' && !it.decision) || (it.type === 'question' && !it.answers) ? { ...it, cancelled: true } : it));
    }
    runs.set(run.id, run);
    if (was === 'running') store.save(run.id, () => stored(run));
  }
  prune();
}

// Every event tells the disk too: a run's state is written at once, its transcript within a moment.
function keep(event, data) {
  if (!store || !data) return;
  if (event === 'remove') return store.remove(data.run);
  const id = event === 'run' ? data.id : data.run;
  const run = runs.get(id);
  if (!run) return;
  const get = () => (runs.get(id) === run ? stored(run) : null);
  if (event === 'run') store.save(id, get);
  else store.later(id, get);
}

function log(run, text) {
  if (!logFile) return;
  const lines = String(text).replace(/\s+$/, '').split('\n');
  try {
    for (const l of lines) appendLog(logFile, `${new Date().toISOString()} ${run.id} ${l}\n`);
  } catch (e) { /* the log is not worth failing a run */ }
}

function emit(event, data) {
  keep(event, data);
  for (const fn of listeners) {
    try { fn(event, data); } catch (e) { /* a dead listener is removed on close */ }
  }
}

// Follow the runs: fn(event, data) gets every event (see the SSE route); returns the way to stop.
function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const newId = () => crypto.randomBytes(6).toString('hex');

// A text file's content, null when there is none.
function readText(abs) {
  try { return fs.readFileSync(abs, 'utf8'); } catch (e) { return null; }
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

const clip = (s, max) => (s.length > max ? `${s.slice(0, max)}...` : s);

// What a tool call is about, in a line or a few: the command of Bash, the file of an edit, the pattern
// of a search, the plan of ExitPlanMode... else the input as JSON.
function summarizeTool(name, input) {
  const i = input || {};
  const s = (v) => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v));
  let text;
  switch (name) {
    case 'Bash': text = s(i.command); break;
    case 'Read': case 'Write': case 'Edit': case 'MultiEdit': text = s(i.file_path); break;
    case 'NotebookEdit': text = s(i.notebook_path); break;
    case 'Glob': case 'Grep': text = [i.pattern, i.path].filter(Boolean).map(s).join('  in  '); break;
    case 'WebFetch': text = s(i.url); break;
    case 'WebSearch': text = s(i.query); break;
    case 'Agent': case 'Task': text = s(i.description || i.prompt); break;
    case 'Skill': text = s(i.skill || i.command); break;
    case 'ExitPlanMode': text = s(i.plan); break;
    case 'TodoWrite': text = ''; break;
    default: text = s(i);
  }
  return clip(text, SUMMARY_MAX);
}

// A run as the browser sees it; with its transcript when `withItems`.
// `files` are the task's own files as the run was given them ({ "task.txt": text, "prompt.txt": text
// | null }), for the record; `given` the names of the files given with the run, and `folder` its
// record's folder in the task folder (null until it has one), where they are, for the run dialog to
// open them. `machine` is this machine: where the run is, as the runs of the other machines say
// theirs (ai/remote.js).
function publicRun(run, withItems = false) {
  const { id, task, cwd, taskDir, command, status, startedAt, endedAt, error, model, use, sessionId, cost, billed, after, files, given, folder } = run;
  const pending = run.pending ? { id: run.pending.id, kind: run.pending.kind, i: run.pending.i } : null;
  return { id, machine, task, cwd, taskDir, command, status, startedAt, endedAt, error, pending, model, use, sessionId, cost, billed, after, files, given, folder, ...(withItems ? { items: run.items } : {}) };
}

function listRuns(withItems = false) {
  return [...runs.values()].map(r => publicRun(r, withItems));
}

function getRun(id) {
  const run = runs.get(id);
  if (!run) throw httpError(404, 'No such run.');
  return run;
}

// Add an item to the transcript; returns its index.
function addItem(run, item) {
  const i = run.items.length;
  run.items.push(item);
  emit('item', { run: run.id, i, item });
  return i;
}

function setItem(run, i, patch) {
  run.items[i] = { ...run.items[i], ...patch };
  emit('item', { run: run.id, i, item: run.items[i] });
}

// Drop the runs that are over and no longer recent: all but the ten latest and those of the last 48
// hours (ai/store.js recent, by when each ended).
function prune() {
  const finished = [...runs.values()].filter(r => r.status !== 'running');
  const kept = new Set(recent(finished, r => r.endedAt || r.startedAt));
  for (const r of finished) {
    if (kept.has(r)) continue;
    runs.delete(r.id);
    emit('remove', { run: r.id });
  }
}

const taskKey = (t) => `${t.work}/${t.repository || ''}/${t.rel}`;

// Start Claude Code on the task at taskDir in the space, for the browser to follow. `taskRef` is
// { work, repository, rel } as the task APIs name the task. 409 while the task has a run going.
// `id` names the run when the caller has a name for it already (a run asked for by another tm server,
// see ai/runner.js); else one is made up. `after` is what Claude is told to do with its changes once
// the work is done ("branch", "push", "pr", joined by commas, see ai/task.js afterOf), or nothing. `files` ([{ name, data: Buffer }])
// are the files given with the run, dropped under the task's prompt: the run's record folder is made
// at once, with them in it (ai/record.js beginRun), and claude is told where they are, to read them.
// The task's prompt.txt is emptied once the run has begun: the run has its text. `model` is the
// model claude is run with (see task.js modelOf), claude's own default when none.
function startRun({ space, taskDir, taskRef, id = null, after = null, model = null, files = [] }) {
  const key = taskKey(taskRef);
  for (const r of runs.values()) {
    if (r.status === 'running' && r.key === key) throw httpError(409, 'Claude Code is already running on this task.');
  }
  if (id && runs.has(id)) throw httpError(409, `There is a run ${id} already.`);
  const given = (Array.isArray(files) ? files : []).filter(f => f && typeof f.name === 'string' && Buffer.isBuffer(f.data));
  let d;
  try {
    d = describeRun(space, taskDir, after);
  } catch (e) {
    throw httpError(400, e.message);
  }
  const startedAt = Date.now();
  let folder = null;
  let rec = null;
  if (given.length) {
    try {
      rec = record.beginRun(taskDir, startedAt, given);
    } catch (e) {
      throw httpError(500, `Cannot write the files given with this run: ${e.message}`);
    }
    folder = rec.folder;
    d = describeRun(space, taskDir, after, rec.files.map(f => path.join(rec.dir, f)));
  }
  const run = begin({
    id: id || newId(),
    key,
    startedAt,
    folder,            // its record, there already when files were given with the run
    given: rec ? rec.files : [],  // the names of the files given with the run, in its record
    task: { ...taskRef, id: d.task.id, title: d.title, key },
    cwd: d.cwd,
    taskDir,
    after: d.after,    // "branch", "push", "pr" joined by commas, or null: what Claude was told to do with its changes after
    use: modelOf(model),  // the model asked for, null for claude's default (`model` is the one it says it is)
    files: { [TASK_FILE]: readText(path.join(taskDir, TASK_FILE)), [PROMPT_FILE]: d.prompt },  // the task's own files as they are, for the record
    input: d.text      // the first prompt claude was given, for the record
  });
  try {
    clearPrompt(taskDir, d.prompt);
  } catch (e) {
    log(run, `cannot empty the prompt.txt: ${e.message}`);
  }
  return run;
}

// Start Claude Code on this machine with `prompt` as it is, on no task (the web UI's Machines dialog):
// in `cwd`, the user's home folder unless given. The run is shaped as a task's, for the browser to
// follow alike: its `task` is { free: true, title (the prompt's first line), key }, with no work, no
// rel and no id, its `taskDir` null, and its `files` the prompt, as a prompt.txt. `id` as in startRun.
// A prompt run in a space, on no task either (the new task dialog's Execute; `cwd` is then the
// space's folder), says which in `work` and `repository`, has the `title` given (the first line of
// the task text typed, when there was one) and the `after` its prompt ends with (see ai/task.js).
// `files` ([{ name, data: Buffer }]) are the files given with the prompt (dropped on the Machines
// dialog's prompt): written into a .claude_<time> folder in the folder the run is kept in (as the
// files of a turn are, see runDir), and claude is told where they are, to read them. `model` as in startRun.
function startPrompt({ prompt, id = null, cwd = os.homedir(), title = '', work = '', repository = '', after = null, model = null, files = [] }) {
  let text = String(prompt || '').trim();
  if (!text) throw httpError(400, 'Missing prompt.');
  if (id && runs.has(id)) throw httpError(409, `There is a run ${id} already.`);
  id = id || newId();
  const key = `${FREE_KEY}${id}`;
  const typed = text;
  const given = (Array.isArray(files) ? files : []).filter(f => f && typeof f.name === 'string' && Buffer.isBuffer(f.data));
  const startedAt = Date.now();
  let givenDir = null;
  let rec = null;
  if (given.length) {
    try {
      rec = record.beginRun(store ? store.dirOf(id) : path.join(os.tmpdir(), `tm-run-${id}`), startedAt, given);
    } catch (e) {
      throw httpError(500, `Cannot write the files given with this run: ${e.message}`);
    }
    givenDir = rec.dir;
    text = `${text}\n\nAttached files (read them):\n${rec.files.map(f => `- ${path.join(rec.dir, f)}`).join('\n')}`;
  }
  return begin({
    id,
    key,
    startedAt,
    givenDir,          // where the files given with the prompt are, for claude to read them there
    given: rec ? rec.files : [],  // their names
    task: { work: String(work || ''), repository: String(repository || ''), rel: '', id: '', title: clip(String(title || '').trim() || typed.split(/\r?\n/)[0].trim(), TITLE_MAX), key, free: true },
    cwd,
    taskDir: null,
    after,
    use: modelOf(model),
    files: { [PROMPT_FILE]: typed },
    input: text
  });
}

// The run begins: `init` is what tells one run from another (see startRun, startPrompt), `input` in
// it the first prompt for claude.
function begin(init) {
  const run = {
    ...init,
    command: null,     // the command line claude was started with, once it is (see spawnClaude)
    stderr: '',        // the end of what claude wrote to stderr
    status: 'running',
    startedAt: init.startedAt || Date.now(),
    endedAt: null,
    error: null,
    items: [],
    pending: null,     // { id, kind, i, input, settle(patch, result) } while Claude waits for an answer
    model: null,
    sessionId: null,
    cost: null,        // what the run's tokens would cost at API prices, from the result: an estimate
    billed: false,     // whether that is paid: Claude Code used with an API key, not a claude.ai login
    folder: init.folder || null,  // its record in the task folder, once written (from the start when files were given with the run): written anew when the run is gone on with
    abort: new AbortController(),
    text: null,        // the index of the text item being streamed, while one is
    done: null,        // resolves the input stream, which ends the session, when the run is over
    over: null,        // settles once the claude of the last turn is gone (see continueRun)
    turn: null         // { dir, from, startedAt, input } while a turn it was gone on with goes: its folder, and where its items begin
  };
  runs.set(run.id, run);
  prune();
  emit('run', publicRun(run));
  log(run, `start: ${run.task.free ? 'prompt' : run.task.id} ${run.task.title} in ${run.cwd} (${permissionMode()}${run.after ? `, after: ${run.after}` : ''}${run.use ? `, model: ${run.use}` : ''})`);
  run.over = loop(run, run.input).catch(e => log(run, `loop: ${e.stack || e.message}`));
  return run;
}

// The run is over: its pending question (if any) refused, its status and end set, the run written
// into the task folder (see ai/record.js; a run on no task has none, and no record) and then everyone
// told, so a browser that re-reads the folder on the news finds the record there.
function end(run, status, error = null) {
  if (run.status !== 'running') return;
  if (run.pending) run.pending.settle({ cancelled: true }, { behavior: 'deny', message: 'The run was stopped.' });
  run.status = status;
  run.endedAt = Date.now();
  run.error = error;
  log(run, `end: ${status}${error ? ` (${error})` : ''}`);
  if (run.taskDir) {
    try {
      saveRecord(run);
      log(run, `recorded in ${run.folder}`);
    } catch (e) {
      log(run, `cannot record the run: ${e.message}`);
    }
  }
  if (run.turn) {
    // the turn the run was gone on with: its part of the transcript, into its own folder
    const { dir, from, startedAt, input } = run.turn;
    run.turn = null;
    try {
      const { files, ...pub } = publicRun(run, false);
      record.saveTurn(dir, { ...pub, startedAt, input, machine, items: run.items.slice(from) });
    } catch (e) {
      log(run, `cannot record the turn: ${e.message}`);
    }
  }
  emit('run', publicRun(run));
  if (run.done) run.done();
  nextTurn(run, status);
}

// Starts Claude Code for the SDK, as the SDK would itself (its spawnClaudeCodeProcess option): with
// the binary and the arguments it gives, which are kept as the run's `command`. What claude writes to
// stderr goes to the log, its end kept to say why a run failed.
function spawnClaude(run) {
  return ({ command, args, cwd, env, signal }) => {
    const line = [command, ...args].map(q).join(' ');
    // the run's own command line is the first; a turn's (the session resumed) is kept on the item of
    // the message it was started with, so each ❯ line of the transcript opens on its own command
    if (run.turn && Number.isInteger(run.turn.item)) {
      setItem(run, run.turn.item, { command: line });
    } else {
      run.command = line;
      emit('run', publicRun(run));
    }
    log(run, `command: ${line}`);
    const child = spawn(command, args, { cwd, env, signal, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (data) => {
      run.stderr = (run.stderr + data).slice(-STDERR_MAX);
      log(run, `claude: ${data}`);
    });
    child.stderr.on('error', () => { /* nothing more to read */ });
    return child;
  };
}

// Write the run into its task folder (ai/record.js saveRun): anew, when it has a record already.
function saveRecord(run) {
  const { files, ...pub } = publicRun(run, true);  // the files go beside run.json, not in it
  run.folder = record.saveRun(run.taskDir, { ...pub, input: run.input, machine }, files, run.folder);
}

// The run's own folder, where its turns are put: its record in the task folder (written first, when
// it has none yet), or, for a run on no task, the folder it is kept in (a temporary one when the runs
// are not kept on disk).
function runDir(run) {
  if (run.taskDir) {
    if (!run.folder) saveRecord(run);
    return path.join(run.taskDir, run.folder);
  }
  return store ? store.dirOf(run.id) : path.join(os.tmpdir(), `tm-run-${run.id}`);
}

// Go on with a run that is over: `prompt` is the next message of its conversation, for Claude Code
// started again on the run's session, and `files` ([{ name, data: Buffer }]) what was dropped with
// it. The turn has a folder of its own in the run's (see runDir), with the prompt and the files as
// they are; claude is told where the files are, then what to do with its changes once this turn's
// work is done (`after`: "branch", "push", "pr", joined by commas, or null, see task.js afterOf; the run's own from here on). The
// run is running again, as when it began. Given while the run still goes, the message waits (its
// item in the transcript says so, `queued`) and is the next turn as soon as this one is done; it is
// dropped (`cancelled`) when the run is stopped or fails instead. 409 when the run has no session (it
// failed before it had one), or while its task has another run going. `model` is the model this turn's
// claude is run with (see startRun), the run's own from here on too.
function continueRun(id, prompt, files = [], after = null, model = null) {
  const run = getRun(id);
  const given = (Array.isArray(files) ? files : []).filter(f => f && typeof f.name === 'string' && Buffer.isBuffer(f.data));
  const typed = String(prompt || '').trim();
  after = afterOf(after);
  model = modelOf(model);
  if (!typed && !given.length) throw httpError(400, 'Missing prompt.');
  const going = run.status === 'running';
  if (!going && !run.sessionId) throw httpError(409, 'This run has no conversation to go on with.');
  if (!going) {
    for (const r of runs.values()) {
      if (r !== run && r.status === 'running' && r.key === run.key) throw httpError(409, 'Claude Code is already running on this task.');
    }
  }
  let turn;
  try {
    turn = record.beginTurn(runDir(run), Date.now(), typed, given);
  } catch (e) {
    throw httpError(500, `Cannot make the folder of this turn: ${e.message}`);
  }
  // what claude is given: what was typed, then where the files are, then what to do after
  const paths = turn.files.map(f => path.join(turn.dir, f));
  const text = [
    typed,
    paths.length ? `Attached files (read them):\n${paths.map(p => `- ${p}`).join('\n')}` : '',
    afterText(after) ? `## After\n${afterText(after)}` : ''
  ].filter(Boolean).join('\n\n');
  const item = { type: 'user', text: typed, files: turn.files, folder: turn.folder, input: text };
  if (going) {
    const i = addItem(run, { ...item, queued: true });
    (run.queue ||= []).push({ i, turn, text, after, model });
    log(run, `queued: next turn (${turn.dir}${turn.files.length ? `: ${turn.files.join(', ')}` : ''})`);
    return run;
  }
  startTurn(run, turn, text, after, model, addItem(run, item));
  return run;
}

// The next turn of a run: Claude Code started again on its session with `text`, the message as
// Claude gets it, `turn` its folder (see record.beginTurn), `after` what the run is told to do with its
// changes from here on, `model` the model it is run with (null: claude's default), `item` the index
// of the message's item in the transcript (the command line the turn's claude is started with is
// kept on it, see spawnClaude). The run is running again, as when it began.
function startTurn(run, turn, text, after, model, item) {
  run.after = after;
  run.use = model;
  run.status = 'running';
  run.endedAt = null;
  run.error = null;
  run.abort = new AbortController();
  run.text = null;
  run.stderr = '';
  run.turn = { dir: turn.dir, from: run.items.length, startedAt: Date.now(), input: text, item };
  emit('run', publicRun(run));
  log(run, `continue: session ${run.sessionId} (${turn.dir}${turn.files.length ? `: ${turn.files.join(', ')}` : ''})`);
  // Once the claude of the turn before is gone (it ends a moment after its result, and would end
  // this turn with itself otherwise); not at all when the run was stopped meanwhile.
  const abort = run.abort;
  run.over = Promise.resolve(run.over)
    .then(() => (run.status === 'running' && run.abort === abort ? loop(run, text, run.sessionId) : null))
    .catch(e => log(run, `loop: ${e.stack || e.message}`));
}

// Once a turn is over: the first message that waited (see continueRun) is the next turn, when the
// run is done and has a session; otherwise those waiting are dropped, their items saying so.
function nextTurn(run, status) {
  const queue = run.queue || [];
  run.queue = [];
  if (!queue.length) return;
  if (status === 'done' && run.sessionId) {
    const [{ i, turn, text, after, model }, ...rest] = queue;
    run.queue = rest;
    setItem(run, i, { queued: false });
    startTurn(run, turn, text, after, model, i);
    return;
  }
  for (const { i } of queue) setItem(run, i, { queued: false, cancelled: true });
}

// The session itself: Claude Code started with the prompt as the first (and only) user message, its
// messages read into the transcript until the result. With `resume` (a session's id), the session
// gone on with: the prompt is its next message.
async function loop(run, prompt, resume = null) {
  let query;
  try {
    ({ query } = await loadSdk());
  } catch (e) {
    addItem(run, { type: 'error', message: `Cannot load the Claude Agent SDK: ${e.message}` });
    end(run, 'failed', e.message);
    return;
  }

  // Streaming input: the one message, then the stream is kept open until the run is over, since
  // closing it would take back a question still waiting for its answer.
  let endInput;
  const finished = new Promise(resolve => { endInput = resolve; });
  run.done = endInput;
  async function* input() {
    yield { type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null, session_id: '' };
    await finished;
  }

  // This turn is the run's while its abort controller is: a run gone on with has a new one, and the
  // end of the turn before (its claude ends a moment after its result) is not the run's then.
  const turn = run.abort;
  const mine = () => run.status === 'running' && run.abort === turn;

  const mode = permissionMode();
  const q = query({
    prompt: input(),
    options: {
      cwd: run.cwd,
      ...(resume ? { resume } : {}),
      ...(run.use ? { model: run.use } : {}),
      // the task folder, and for a turn of a run on no task its own folder, where the files given with it are
      additionalDirectories: [run.taskDir, run.turn && !run.taskDir ? run.turn.dir : null, run.givenDir].filter(d => d && !samePath(run.cwd, d)),
      permissionMode: mode,
      ...(mode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {}),
      extraArgs: { chrome: null },
      canUseTool: (name, toolInput, opts) => ask(run, name, toolInput, opts),
      abortController: turn,
      includePartialMessages: true,
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      title: `tm ${[run.task.id, run.task.title].filter(Boolean).join(' ')}`,
      spawnClaudeCodeProcess: spawnClaude(run)
    }
  });

  try {
    for await (const msg of q) if (run.abort === turn) handle(run, msg);
    if (mine()) end(run, 'done');
  } catch (e) {
    if (mine()) {
      if (turn.signal.aborted) {
        end(run, 'stopped');
      } else {
        // what claude said last on stderr is the reason, when the error does not carry it
        const said = run.stderr.trim();
        const message = said && !e.message.includes(said) ? `${e.message}\n${said}` : e.message;
        addItem(run, { type: 'error', message });
        end(run, 'failed', message);
      }
    }
  } finally {
    endInput();
  }
}

// One message of the session into the transcript. Messages of subagents (parent_tool_use_id set) are
// left out: the main agent's tool call stands for them.
function handle(run, msg) {
  switch (msg.type) {
    case 'system':
      if (msg.subtype === 'init') {
        run.model = msg.model || null;
        run.sessionId = msg.session_id || null;
        // 'none': no API key, a claude.ai login (the usage counts against the subscription, not in dollars)
        run.billed = !!msg.apiKeySource && msg.apiKeySource !== 'none';
        emit('run', publicRun(run));
      }
      break;
    case 'stream_event':
      if (!msg.parent_tool_use_id) streamEvent(run, msg.event);
      break;
    case 'assistant':
      if (msg.parent_tool_use_id) break;
      for (const block of msg.message?.content || []) {
        if (block.type === 'text') finishText(run, block.text);
        // a question of Claude's own, and a plan to approve, are their own items (see ask), not tool calls
        else if (block.type === 'tool_use' && !ASKED_TOOLS.includes(block.name)) addItem(run, { type: 'tool', id: block.id, name: block.name, summary: summarizeTool(block.name, block.input), done: false });
      }
      break;
    case 'user': {
      if (msg.parent_tool_use_id) break;
      const content = msg.message?.content;
      if (!Array.isArray(content)) break;
      for (const block of content) if (block.type === 'tool_result') toolResult(run, block);
      break;
    }
    case 'result':
      result(run, msg);
      break;
    default:
      break;
  }
}

// Claude's text as it is written: a text item opened when a text block starts, grown by each delta
// (the browser appends it), and set to the whole block when the assistant message delivers it.
function streamEvent(run, ev) {
  if (!ev) return;
  if (ev.type === 'content_block_start' && ev.content_block?.type === 'text') {
    run.text = addItem(run, { type: 'text', text: ev.content_block.text || '' });
  } else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && run.text !== null) {
    run.items[run.text].text += ev.delta.text;
    emit('delta', { run: run.id, i: run.text, text: ev.delta.text });
  }
}

function finishText(run, text) {
  if (run.text !== null) {
    const i = run.text;
    run.text = null;
    if (!text && !run.items[i].text) return;
    setItem(run, i, { text: text || run.items[i].text });
  } else if (text) {
    addItem(run, { type: 'text', text });
  }
}

function toolResult(run, block) {
  const i = run.items.findIndex(it => it.type === 'tool' && it.id === block.tool_use_id);
  if (i < 0) return;
  const c = block.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter(x => x.type === 'text').map(x => x.text).join('\n') : '';
  setItem(run, i, { done: true, isError: !!block.is_error, result: clip(text, RESULT_MAX) });
}

function result(run, msg) {
  run.cost = typeof msg.total_cost_usd === 'number' ? msg.total_cost_usd : null;
  const errors = Array.isArray(msg.errors) ? msg.errors.join('\n') : '';
  addItem(run, {
    type: 'result',
    subtype: msg.subtype,
    isError: !!msg.is_error,
    durationMs: msg.duration_ms,
    turns: msg.num_turns,
    costUsd: run.cost,
    text: errors
  });
  end(run, msg.is_error ? 'failed' : 'done', msg.is_error ? (errors || msg.subtype) : null);
}

// What Claude would ask in the terminal, asked in the browser: the run's pending question, answered
// by answerRun (or refused when the run is stopped). Resolves to the SDK's permission result.
function ask(run, name, input, { signal, decisionReason } = {}) {
  return new Promise((resolve) => {
    const id = newId();
    const question = name === 'AskUserQuestion';
    const i = question
      ? addItem(run, { type: 'question', questions: Array.isArray(input?.questions) ? input.questions : [], answers: null })
      : addItem(run, { type: 'permission', toolName: name, summary: summarizeTool(name, input), reason: decisionReason || '', decision: null });
    const settle = (patch, permission) => {
      if (!run.pending || run.pending.id !== id) return;
      run.pending = null;
      setItem(run, i, patch);
      emit('run', publicRun(run));
      resolve(permission);
    };
    run.pending = { id, kind: question ? 'question' : 'permission', i, input, settle };
    if (signal) signal.addEventListener('abort', () => settle({ cancelled: true }, { behavior: 'deny', message: 'The run was stopped.' }), { once: true });
    emit('run', publicRun(run));
    log(run, `asks: ${name}`);
  });
}

// The browser's answer to the run's pending question `pendingId`: { decision: "allow" | "deny" } for a
// permission, { answers: { "<question>": "<answer>" } } for a question. Answers the run.
function answerRun(id, pendingId, body) {
  const run = getRun(id);
  const p = run.pending;
  if (!p || p.id !== pendingId) throw httpError(409, 'That question is not waiting for an answer any more.');
  if (p.kind === 'question') {
    const answers = body?.answers;
    if (!answers || typeof answers !== 'object' || Array.isArray(answers) || !Object.values(answers).every(v => typeof v === 'string')) {
      throw httpError(400, 'Missing answers.');
    }
    p.settle({ answers }, { behavior: 'allow', updatedInput: { questions: run.items[p.i].questions, answers } });
  } else {
    const decision = body?.decision;
    if (decision !== 'allow' && decision !== 'deny') throw httpError(400, 'decision must be "allow" or "deny".');
    p.settle({ decision }, decision === 'allow'
      ? { behavior: 'allow', updatedInput: p.input }
      : { behavior: 'deny', message: 'The user refused this in the tm web UI.' });
  }
  log(run, `answered: ${p.kind}`);
  return run;
}

// Stop a run: Claude Code is interrupted, a pending question refused.
function stopRun(id) {
  const run = getRun(id);
  if (run.status !== 'running') throw httpError(409, 'This run is over.');
  run.abort.abort();
  end(run, 'stopped');
  return run;
}

// Remove a run that is over from the runs kept (the Machine runs dialog's ×): gone from the list and
// from the disk, its own folder with it. A run's record in its task folder (ai/record.js) stays.
// 409 while it still goes.
function removeRun(id) {
  const run = getRun(id);
  if (run.status === 'running') throw httpError(409, 'This run is still going: stop it first.');
  runs.delete(run.id);
  emit('remove', { run: run.id });
}

module.exports = { configure, subscribe, listRuns, publicRun, startRun, startPrompt, continueRun, answerRun, stopRun, removeRun, summarizeTool, FREE_KEY, TITLE_MAX };
