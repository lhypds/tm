// The runner of taskmgrd: runs Claude Code on this machine for the tm server it syncs with
// (SYNC_SERVER), so a task of a copy pushed from here can be run from the server's web UI where the
// tasks, the source code and the claude login are. On with AI_RUNNER=1 in .env (see taskmgrd.js).
//
// It keeps one connection open to the server, GET /api/sync/ai/commands (a text/event-stream, see
// server/ai/ai.js), reads the commands the server's browsers give (run, prompt, which runs a prompt on
// no task, in the home folder here, answer, stop, forget, which
// removes a run's record from the task folder here, see ai/record.js, and tm, which runs a tm command
// here, `tm restart` say, or `tm exec` with a shell command of the browser's, in a process of its own,
// see utils/tmcommand.js, and sends what it prints back as `tm` events; see ai/remote.js), carries
// each out on this machine's session (ai/session.js) and acknowledges it (an
// `ack` event: ok, or the error for the browser). Every event of the session goes back as it happens,
// POST /api/sync/ai/events, a snapshot of the runs first each time the connection is made, so the
// server shows these runs as it shows its own. A connection lost is made again, with growing waits.
//
// A run command carries the task's text files as the server has them (task.txt, prompt.txt): they are
// written here first when they differ, since a prompt typed in the server's web UI is only in its copy
// until then (the push that follows sends them back, so nothing is lost; a file the server has not is
// left as it is here). The files given with the run (`given`, dropped under the prompt in the server's
// web UI) come in the command too, and go into the run's record folder here. A task the server has at a path this machine has not is looked for by its id
// (it may be in another status folder here) and, when it is nowhere here, made at that path.
//
// The connection is kept by every taskmgrd, with AI_RUNNER=1 or not (`ai`): without it the commands
// about Claude Code (run, prompt, answer, stop) are refused, and what is left is tm and the three
// commands of the browser that is on this machine (the server's web UI opened here, see
// src/utils/here.js): open, a folder of taskmgr.json or a task in it shown in the file manager here
// (Finder, Explorer), code, the source code of a repository opened in VS Code here, and calendar, a new event in Apple's Calendar here (utils/calendar.js).
//
// With `window` on (AI_RUNNER_WINDOW=1 in .env) each run also opens a terminal window on this machine
// that shows the transcript as it grows and closes a while after the run (ai/window.js), for whoever
// sits here; the server's browser is where the run is answered, as before.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { TASK_FILE, PROMPT_FILE, TASK_FOLDER_RE, folderId, openFolder } = require('../utils/task');
const { newEvent } = require('../utils/calendar');
const { openInCode } = require('../utils/editor');
const { resolveConfig, DEFAULT_DATA_DIR } = require('../server/config');
const { isDirectory, spaceOf, taskDirIn, taskDirsUnder, afterOf, modelOf } = require('./task');
const { deleteRecord } = require('./record');
const { watchRuns } = require('./window');
const { tmCommandOf, tmCommandLabel, startTmCommand, followTmCommand, lastTmCommand } = require('../utils/tmcommand');

const RETRY_MS = [2000, 5000, 15000, 60000];  // waits before connecting again, the last one repeating
const FLUSH_MS = 50;                          // events are sent together after this long
const TM_RECENT_MS = 10 * 60 * 1000;          // a tm command begun this long ago at most is told of again on connecting
const TM_TEXT_MAX = 512 * 1024;               // what is kept of what a tm command printed, its end

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// The messages of a text/event-stream, { event, data }, from its body (a web ReadableStream).
async function* sseMessages(body) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const msg = { event: '', data: '' };
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) msg.event = line.slice(6).trim();
        else if (line.startsWith('data:')) msg.data += (msg.data ? '\n' : '') + line.slice(5).replace(/^ /, '');
      }
      if (msg.event || msg.data) yield msg;
    }
  }
}

// Start the runner; `server` is SYNC_SERVER, `token` SYNC_SERVER_TOKEN, `machineId` MACHINE_ID, and
// log / warn the daemon's. `ai` is whether Claude Code is run here for the server (AI_RUNNER; the
// commands about it are refused otherwise) and `port` the port of the web UI on this machine, told
// to the server for the browsers that look for it. `session` is this machine's runs (ai/session.js unless a test gives
// another), `getWorks` the works of taskmgr.json as they are now (read each time, as the file may
// change), `logFile` where the runs log what claude writes to stderr, `window` whether each run opens
// a terminal window here (AI_RUNNER_WINDOW): false, or { terminal, closeAfter } as ai/window.js
// watchRuns takes them (which terminal on macOS, and the seconds the window stays after the run).
// `commandLog` is where a tm command run for the server (the `tm` command) writes what it prints, and
// `commandWindow` ({ terminal, closeAfter }) the terminal window it is shown in on macOS and Windows.
// `runsDir` is the folder this machine's runs are kept in, on disk (ai/session.js): not the one of the
// web UI server of this machine, which keeps its own.
// Returns { stop }.
function startRunner({ server, token, machineId, log, warn, logFile, ai = true, port = null, commandLog = path.join(__dirname, '..', 'logs', 'command.log'), commandWindow = {}, window = false, runsDir = path.join(DEFAULT_DATA_DIR, 'runs', 'runner'), session = require('./session'), getWorks = () => resolveConfig().getWorks(), open = openFolder, code = openInCode, calendar = newEvent }) {
  session.configure({ logFile, machine: machineId, runsDir });
  // The runs asked from a browser on this very machine (`window: false` in the command, see
  // server/ai/ai.js), by id: they open no window here, the browser shows them already.
  const noWindow = new Set();
  const unwatch = ai && window ? watchRuns(session, { server, machine: machineId, log, warn, ...window, skip: (id) => noWindow.has(id) }) : null;
  const offNoWindow = session.subscribe((event, data) => {
    if (event === 'run' && data && data.status !== 'running' && data.status !== 'queued') noWindow.delete(data.id);
  });
  const headers = { Authorization: `Bearer ${token}`, 'X-Machine-Id': encodeURIComponent(machineId), 'X-Ai-Runner': ai ? '1' : '0', ...(port ? { 'X-Web-Port': String(port) } : {}) };

  let stopped = false;
  let abort = null;        // the connection under way, to end it
  let connected = false;   // the stream is open: the session's events are sent as they happen
  let failures = 0;

  // ---------- events to the server ----------

  // The events wait FLUSH_MS and go together, in order, one request at a time. Each is written out as
  // it comes (as the web UI's event stream writes it), since the session hands out its items by
  // reference and grows a text item after telling of it: kept as objects, an item would go out with
  // the text its deltas add again. A request that fails drops the connection: the next one begins
  // with a snapshot, so nothing is missed for long.
  let queue = [];   // the events, each serialized
  let sending = false;

  function enqueue(event, data) {
    queue.push(JSON.stringify({ event, data }));
    if (!sending) {
      sending = true;
      setTimeout(flush, FLUSH_MS);
    }
  }

  async function flush() {
    try {
      while (queue.length) {
        const events = queue;
        queue = [];
        await post(events);
      }
    } catch (e) {
      queue = [];
      warn(`runner: ${e.message}`);
      if (abort) abort.abort();
    } finally {
      sending = false;
    }
  }

  // Send serialized events, in order.
  async function post(events) {
    let res;
    try {
      res = await fetch(`${server}/api/sync/ai/events`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: `{"events":[${events.join(',')}]}`,
        signal: AbortSignal.timeout(30 * 1000)
      });
    } catch (e) {
      throw new Error(`cannot reach ${server} (${e.name === 'TimeoutError' ? 'no answer in time' : (e.cause && e.cause.code) || e.message})`);
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(`${server} answered ${res.status}${data.error ? `: ${data.error}` : ''}`);
    }
  }

  // ---------- what the tm commands print ----------

  // A tm command run for the server (the `tm` command) is followed in `commandLog`, by its id, and
  // what it prints goes to the server as `tm` events, for its Machines dialog: { id, text } as it
  // comes, { id, done: true, code } once it ended (code 0: done; null: not known). On connecting,
  // each one followed is sent whole ({ id, command, arg, startedAt, text, reset: true, done, code },
  // `arg` the command's argument, the shell command of `tm exec`, '' for the others), and so is the
  // last one in the log when it is recent: after `tm restart` it is the new taskmgrd that tells how
  // the command that restarted it went on.
  const tmRuns = new Map();   // id -> { id, command, arg, startedAt, text, done, code, stop() }

  function followCommand({ id, command, arg = '', startedAt, from }) {
    if (tmRuns.has(id)) return;
    for (const [k, c] of tmRuns) if (c.done && Date.now() - c.startedAt > TM_RECENT_MS) tmRuns.delete(k);
    const c = { id, command, arg, startedAt, text: '', done: false, code: null, stop: () => {} };
    tmRuns.set(id, c);
    c.stop = followTmCommand(commandLog, id, {
      from,
      onText: (text) => {
        c.text = (c.text + text).slice(-TM_TEXT_MAX);
        if (connected) enqueue('tm', { id, text });
      },
      onEnd: (code) => {
        c.done = true;
        c.code = code;
        if (connected) enqueue('tm', { id, done: true, code });
      }
    }).stop;
  }

  function tellCommands() {
    const last = lastTmCommand(commandLog);
    if (last && Date.now() - last.startedAt < TM_RECENT_MS) followCommand(last);
    for (const c of tmRuns.values()) enqueue('tm', { id: c.id, command: c.command, arg: c.arg, startedAt: c.startedAt, text: c.text, reset: true, done: c.done, code: c.code });
  }

  const sizeOf = (file) => {
    try { return fs.statSync(file).size; } catch (e) { return 0; }
  };

  // ---------- the commands ----------

  // The task the command names, here: its space by work and repository as in taskmgr.json now, its
  // folder at `rel`, else by its id anywhere in the space, else made at `rel` (for a run; `make`
  // false, as for forgetting a record, refuses then).
  function locate({ work, repository, rel }, make = true) {
    const space = spaceOf(getWorks(), String(work || ''), String(repository || ''));
    if (!space) throw httpError(404, `No ${repository ? `repository "${repository}" in "${work}"` : `work "${work}"`} on ${machineId}.`);
    if (!space.root) throw httpError(404, `"${work}" has no tasks folder of its own on ${machineId}.`);
    if (!isDirectory(space.root)) throw httpError(404, `Folder not found on ${machineId}: ${space.root}`);
    const relPath = String(rel || '');
    try {
      return { space, taskDir: taskDirIn(space, relPath), made: false };
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    const name = path.basename(relPath);
    const id = folderId(name);
    if (!TASK_FOLDER_RE.test(name)) throw httpError(400, `"${name}" is not a task folder name.`);
    const found = [...taskDirsUnder(space.root)].filter(d => folderId(path.basename(d)) === id);
    if (found.length === 1) return { space, taskDir: found[0], made: false };
    if (found.length > 1) throw httpError(409, `${found.length} tasks on ${machineId} have the id ${id}; which one?`);
    if (!make) throw httpError(404, `No task ${relPath} on ${machineId}.`);
    const abs = path.resolve(space.root, relPath);
    const toRoot = path.relative(space.root, abs);
    if (!toRoot || toRoot.startsWith('..') || path.isAbsolute(toRoot)) throw httpError(400, 'Path is outside the tasks root.');
    fs.mkdirSync(abs, { recursive: true });
    return { space, taskDir: abs, made: true };
  }

  // The task's text files as the server has them, written here when they differ. Returns the names written.
  function writeFiles(taskDir, files) {
    const written = [];
    if (!files || typeof files !== 'object') return written;
    for (const name of [TASK_FILE, PROMPT_FILE]) {
      const text = files[name];
      if (typeof text !== 'string') continue;  // null: the server has none, what is here stays
      const abs = path.join(taskDir, name);
      let here = null;
      try { here = fs.readFileSync(abs, 'utf8'); } catch (e) { /* none here */ }
      if (here === text) continue;
      fs.writeFileSync(abs, text, 'utf8');
      written.push(name);
    }
    return written;
  }

  // The folder the server's tree shows for a space, here: a work's tasks folder, a repository's
  // source code folder (its tasks folder when it has none).
  function folderOf({ work, repository }) {
    const w = getWorks().find(x => x.work === String(work || ''));
    const p = repository ? w?.repositories.find(x => x.name === String(repository)) : null;
    if (!w || (repository && !p)) throw httpError(404, `No ${repository ? `repository "${repository}" in "${work}"` : `work "${work}"`} on ${machineId}.`);
    const dir = p ? p.sourcePath || p.root : w.root;
    if (!dir) throw httpError(404, `"${work}" has no tasks folder of its own on ${machineId}.`);
    if (!isDirectory(dir)) throw httpError(404, `Folder not found on ${machineId}: ${dir}`);
    return dir;
  }

  const AI_COMMANDS = ['run', 'prompt', 'continue', 'answer', 'stop', 'remove'];

  // Carry a command out and acknowledge it, once it is done (a new event takes a few seconds).
  async function handle(cmd) {
    const reply = (extra) => enqueue('ack', { id: cmd.id, ...extra });
    try {
      if (!ai && AI_COMMANDS.includes(cmd.type)) throw httpError(409, `Claude Code is not run on ${machineId} for the server: AI_RUNNER=1 in its .env turns it on.`);
      switch (cmd.type) {
        case 'run': {
          const { space, taskDir, made } = locate(cmd);
          if (cmd.window === false && cmd.run) noWindow.add(String(cmd.run));
          const written = writeFiles(taskDir, cmd.files);
          const given = (Array.isArray(cmd.given) ? cmd.given : []).map(f => ({ name: String(f?.name || ''), data: Buffer.from(String(f?.data || ''), 'base64') }));
          const run = session.startRun({ id: String(cmd.run || '') || null, space, taskDir, taskRef: { work: space.work, repository: space.repository, rel: String(cmd.rel || '') }, after: afterOf(cmd.after), model: modelOf(cmd.model), files: given });
          log(`runner: run ${run.id}: ${run.task.id} ${run.task.title} in ${run.cwd}${made ? ' (task made here)' : ''}${written.length ? ` (${written.join(', ')} written)` : ''}`);
          break;
        }
        case 'prompt': {
          // in a space's folder when the command names one (the new task dialog's Execute), else at home
          if (cmd.window === false && cmd.run) noWindow.add(String(cmd.run));
          const inSpace = cmd.work ? { cwd: folderOf(cmd), work: String(cmd.work), repository: String(cmd.repository || ''), title: String(cmd.title || ''), after: afterOf(cmd.after) } : {};
          const given = (Array.isArray(cmd.given) ? cmd.given : []).map(f => ({ name: String(f?.name || ''), data: Buffer.from(String(f?.data || ''), 'base64') }));
          const run = session.startPrompt({ id: String(cmd.run || '') || null, prompt: cmd.prompt, ...inSpace, model: modelOf(cmd.model), files: given });
          log(`runner: run ${run.id}: prompt "${run.task.title}" in ${run.cwd}`);
          break;
        }
        case 'continue':
          session.continueRun(String(cmd.run || ''), cmd.prompt, (Array.isArray(cmd.files) ? cmd.files : []).map(f => ({ name: String(f?.name || ''), data: Buffer.from(String(f?.data || ''), 'base64') })), afterOf(cmd.after), modelOf(cmd.model));
          log(`runner: run ${cmd.run} gone on with`);
          break;
        case 'answer':
          session.answerRun(String(cmd.run || ''), String(cmd.pending || ''), cmd.body || {});
          break;
        case 'stop':
          session.stopRun(String(cmd.run || ''));
          break;
        case 'remove':
          session.removeRun(String(cmd.run || ''));
          log(`runner: run ${cmd.run} removed`);
          break;
        case 'forget': {
          const { space, taskDir } = locate(cmd, false);
          deleteRecord(taskDir, String(cmd.folder || ''));
          log(`runner: forgot ${cmd.folder} of ${space.label} ${cmd.rel}`);
          break;
        }
        case 'tm': {
          // In a process of its own, not a child of this one: `tm restart` stops this very daemon. Shown
          // in a terminal window here where there is one (macOS, Windows). `command` is the name and
          // `arg` its argument (`exec`: the shell command, run in the home folder here).
          const parsed = tmCommandOf(cmd.command, cmd.arg);
          if (!parsed) throw httpError(400, `"${[cmd.command, cmd.arg].filter(Boolean).join(' ')}" is not a tm command that can be run from the server.`);
          const { name, arg } = parsed;
          const id = /^[\w-]+$/.test(String(cmd.run || '')) ? String(cmd.run) : crypto.randomBytes(6).toString('hex');
          const from = sizeOf(commandLog);
          startTmCommand(name, commandLog, { ...commandWindow, id, arg, warn: (m) => warn(`runner: ${m}`) });
          followCommand({ id, command: name, arg, startedAt: Date.now(), from });
          log(`runner: ${tmCommandLabel(name, arg)} started for the server (its output: ${commandLog})`);
          break;
        }
        case 'open': {
          // For the browser that is on this machine: the task's folder, or the space's.
          const dir = cmd.rel ? locate(cmd, false).taskDir : folderOf(cmd);
          open(dir);
          log(`runner: opened ${dir} for the server`);
          break;
        }
        case 'code': {
          // For the browser that is on this machine: the repository's source code, in VS Code.
          const p = getWorks().find(x => x.work === String(cmd.work || ''))?.repositories.find(x => x.name === String(cmd.repository || ''));
          if (!p) throw httpError(404, `No repository "${cmd.repository}" in "${cmd.work}" on ${machineId}.`);
          if (!p.sourcePath) throw httpError(404, `"${cmd.repository}" has no source_path on ${machineId}.`);
          if (!isDirectory(p.sourcePath)) throw httpError(404, `Folder not found on ${machineId}: ${p.sourcePath}`);
          code(p.sourcePath);
          log(`runner: opened ${p.sourcePath} in VS Code for the server`);
          break;
        }
        case 'calendar': {
          const date = String(cmd.date || '');
          const until = String(cmd.until || '');
          if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || (until && !/^\d{4}-\d{2}-\d{2}$/.test(until))) throw httpError(400, 'Invalid day.');
          await calendar(date, String(cmd.title || '').trim().slice(0, 200) || 'New Event', until);
          log(`runner: new event on ${date}${until ? ` to ${until}` : ''} in Calendar for the server`);
          break;
        }
        default:
          throw httpError(400, `Unknown command "${cmd.type}".`);
      }
      reply({ ok: true });
    } catch (e) {
      warn(`runner: ${cmd.type}: ${e.message}`);
      reply({ ok: false, status: e.status || 500, error: e.message });
    }
  }

  // ---------- the connection ----------

  // One connection: open the stream, send the runs as they are, then follow the session and read the
  // commands until the stream ends.
  async function connection(signal) {
    let res;
    try {
      res = await fetch(`${server}/api/sync/ai/commands`, { headers: { ...headers, Accept: 'text/event-stream' }, signal });
    } catch (e) {
      if (signal.aborted) return;
      throw new Error(`cannot reach ${server} (${(e.cause && e.cause.code) || e.message})`);
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(`${server} answered ${res.status}${data.error ? `: ${data.error}` : ''}`);
    }
    if (failures) log(`runner: ${server} answers again`);
    failures = 0;
    connected = true;
    log(`runner: connected to ${server} as ${machineId}${ai ? ', running Claude Code for it' : ''}`);
    const snapshot = session.listRuns(true);
    const off = session.subscribe((event, data) => { if (connected) enqueue(event, data); });
    enqueue('snapshot', { runs: snapshot });
    tellCommands();
    try {
      for await (const msg of sseMessages(res.body)) {
        if (msg.event !== 'command') continue;
        let cmd;
        try { cmd = JSON.parse(msg.data); } catch (e) { continue; }
        if (cmd && typeof cmd === 'object') handle(cmd);
      }
    } finally {
      connected = false;
      off();
    }
    if (!signal.aborted) throw new Error('the connection closed');
  }

  async function loop() {
    while (!stopped) {
      abort = new AbortController();
      try {
        await connection(abort.signal);
      } catch (e) {
        if (stopped) break;
        failures++;
        const wait = RETRY_MS[Math.min(failures - 1, RETRY_MS.length - 1)];
        warn(`runner: ${e.message}; connecting again in ${wait / 1000}s`);
        await new Promise(resolve => {
          const t = setTimeout(resolve, wait);
          abort.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
        });
      }
    }
  }

  loop();

  return {
    stop() {
      stopped = true;
      connected = false;
      if (abort) abort.abort();
      if (unwatch) unwatch();
      offNoWindow();
      for (const c of tmRuns.values()) c.stop();
    }
  };
}

module.exports = { startRunner, sseMessages };
