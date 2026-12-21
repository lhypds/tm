// The web UI's API for running Claude Code on a task, mounted by index.js under /api after the login
// guard, so every route needs a session:
//
//   GET    /api/ai/events            the runs, live: a text/event-stream (SSE) of events (see below)
//   GET    /api/ai/runs              the runs, with their transcripts: { runs }
//   POST   /api/ai/file              ?name=<file name>, the raw file as the body: a file to give with a run
//                                    about to be started (dropped under a task's prompt); { key, name, size }
//   POST   /api/ai/run               { work, repository?, rel, after?, model?, machine?, here?, files? }: start Claude Code on that task; 201 { run }.
//                                    `files` are the keys of the files given with it (see above), written into
//                                    the run's record folder (.claude_<time>) on the run's machine as it starts.
//                                    `after` ("branch", "push", "pr", joined by commas) is what Claude is told to do with its changes
//                                    once done: a new branch, commit and push, a pull request, any of them (see ai/task.js).
//                                    `model` ("opus", "claude-opus-5-5"...) is the model claude is run with, its
//                                    default when none; the routes below that start or go on with a run take it too
//   POST   /api/ai/prompt            { work, repository?, prompt, text?, after?, model?, machine? }: start Claude Code in that
//                                    space with the prompt, on no task and making none (the new task dialog's
//                                    Execute); `text` is the task text typed there, given as context; 201 { run }
//   POST   /api/ai/analyze           { url, work?, repository? } (JSON), or ?name=<file name>&work&repository
//                                    with the raw file as the body (application/octet-stream): Claude Code
//                                    reads the link or the file, here, and answers a task made from it:
//                                    { text, space: { work, repository } | null }, the space picked among
//                                    those with a tasks folder by their descriptions, work / repository
//                                    the one open in the web UI (see ai/analyze.js; the search box's
//                                    enter on a pasted URL or file)
//   POST   /api/ai/title             { prompt, text? }: the task the prompt is for is named, here: { text }, a short
//                                    title on the first line and a short description under it, by OpenAI with
//                                    OPENAI_API_KEY set, else by Claude Code (see ai/title.js; the new task
//                                    dialog's brain beside the prompt, and its Create with the task text left
//                                    empty). `text` is what was typed so far
//   GET    /api/ai/machines         the machines Claude Code can be run on from here: { machines }
//   DELETE /api/ai/machines/<name>   forget a machine: { ok }
//   POST   /api/ai/machine/run       { machine, prompt, model?, files? }: start Claude Code on that machine with the prompt as
//                                    it is, on no task, in its user's home folder; 201 { run }. `files` are the keys
//                                    of the files given with it (POST /api/ai/file), written into the run's own
//                                    folder there (a .claude_<time> in it), for Claude to read
//   POST   /api/ai/machine/command   { machine, command }: run a tm command ("/restart") on that machine, in a
//                                    process of its own there; { ok: true, command, id }, `id` naming it in
//                                    the `command` events that carry what it prints
//   POST   /api/ai/runs/:id/answer   { pending, decision } or { pending, answers }: answer the run's question; { run }
//   POST   /api/ai/runs/:id/stop     stop the run; { run }
//   DELETE /api/ai/runs/:id          remove a run that is over from the runs kept (its record in the task folder
//                                    stays); { ok: true }. 409 while it goes
//   DELETE /api/ai/commands/:id      remove a tm command that is over, and what it printed; { ok: true }
//   POST   /api/ai/runs/:id/file     ?name=<file name>, the raw file as the body: a file to give with the next
//                                    message of that run; { key, name, size }. Held here until the message comes
//   POST   /api/ai/runs/:id/continue { prompt, files?, after?, model? }: go on with a run that is over, `prompt` the next message
//                                    of its conversation (Claude Code is started again on its session), `files`
//                                    the keys of the files given with it (see above), which are written into
//                                    the turn's folder on the run's machine, `after` ("branch", "push", "pr", joined by commas, or null) what
//                                    Claude is told to do with its changes once this turn is done; { run }
//   GET    /api/ai/saved/:folder     ?work&repository&rel: a run's record in the task folder (see ai/record.js); { run }
//   DELETE /api/ai/saved/:folder     ?work&repository&rel: remove that record; { ok: true }
//
// The event stream starts with `snapshot` { runs, commands } (the runs with their transcripts, and the
// tm commands given to the machines with what they printed so far), then sends
// `command` { id, machine, command, startedAt, text, reset, done, code } (a tm command on a machine:
// `text` is what it printed since the last one, or all of it with `reset`; `done` once it ended,
// with its exit `code`, null when not known),
// `run` (a run's state: status, pending question...), `item` { run, i, item } (one item of a run's
// transcript, new or changed), `delta` { run, i, text } (text appended to a transcript item) and
// `remove` { run } as they happen, with a comment every 25 seconds to keep the connection.
//
// A task of this machine runs here (ai/session.js). A task of a copy pushed from another machine by
// its taskmgrd (server/sync.js) runs on that machine, where the tasks, the source code and the claude
// login are, through its runner (ai/runner.js; ai/remote.js keeps those runs here): the run says so
// in `machine`, is `queued` until the machine starts it, and needs the machine's runner connected
// (409 otherwise). A machine whose runner is connected can also be given a prompt of its own, on no
// task (the Machines dialog): such a run has `task.free`, no task folder and so no record. A run that is over is kept in the task folder by the machine that ran it (ai/record.js;
// GET /api/task lists a task's records), and comes here with the task when it is pushed; removing a
// record of a pushed copy goes through that machine too. The same connection carries what is not
// about Claude Code, for index.js and calendar.js: a folder opened, a new event made, on the machine
// the browser is on (openOnMachine, newEventOnMachine). The runner's own routes, with the sync token
// rather than a login (createAiRunnerApp):
//
//   GET    /api/sync/ai/commands     the commands for this machine, live: a text/event-stream of `command` events
//   POST   /api/sync/ai/events       { events: [{ event, data }] }: the events of its session, and its acks
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const { TASK_FILE, PROMPT_FILE, readPrompt, clearPrompt, readTaskDir } = require('../../utils/task');
const { isDirectory, spaceOf, spacesOf, taskDirIn, titleOf, afterOf, modelOf, buildFreePrompt, cwdOf } = require('../../ai/task');
const session = require('../../ai/session');
const remote = require('../../ai/remote');
const record = require('../../ai/record');
const { analyze } = require('../../ai/analyze');
const { nameTask } = require('../../ai/title');
const { appendLog } = require('../../utils/logfile');
const { DEFAULT_DATA_DIR } = require('../config');

const KEEP_MS = 25 * 1000;  // a comment this often keeps an event stream open
const UPLOAD_KEEP_MS = 10 * 60 * 1000;  // how long a file dropped under a run, or a prompt, waits for its message, or its run

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// Whether a run on `machine` was asked by a browser on that very machine (`here` in the body, see
// src/ai/api.js): the run then opens no terminal window there, as the user already sees it in the
// browser; a run on another machine opens one for whoever sits there (ai/window.js).
const onHere = (body, machine) => !!machine && String(body?.here || '') === machine;

// Open an event stream on res: returns the way to send an event. Comments keep it open; `onClose`
// is called when the client goes.
function eventStream(req, res, onClose) {
  res.status(200).set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders();
  const beat = setInterval(() => res.write(': keep\n\n'), KEEP_MS);
  req.on('close', () => {
    clearInterval(beat);
    onClose();
  });
  return (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// `locate(space)` says where a space's tasks are: { remote, machine, machines }, `remote` whether the folder is
// a copy pushed from another machine and `machine` that machine as the web UI shows it ({ name,
// online, runner }, see index.js), null when unknown. `machine` is this machine's name, for the records
// of its runs (MACHINE_ID; the hostname when not given). `machines()` lists the machines that sync with
// this server, [{ name, seenAt, online }] (server/sync.js allMachines), for GET /api/ai/machines, and
// `forgetMachine(name)` forgets one of them (server/sync.js forgetMachine). `synced(what, space, abs)`
// tells the sync of a write to a pushed copy (see index.js).
function createAiApp({ config, logFile, machine, locate = () => ({ remote: false, machine: null }), machines = () => [], forgetMachine = () => {}, synced = () => () => {} }) {
  // the runs are kept on disk: this machine's, those of the other machines, and the tm commands given to them
  const runsDir = path.join(DEFAULT_DATA_DIR, 'runs');
  session.configure({ logFile, machine, runsDir: path.join(runsDir, 'server') });
  remote.configure({ runsDir: path.join(runsDir, 'remote'), commandsDir: path.join(runsDir, 'commands') });
  const app = express.Router();

  // The space a request names, as the task APIs do (work, repository "" for the common tasks).
  function spaceFrom(params) {
    const work = String(params.work || '');
    const repository = String(params.repository || '');
    if (!work) throw httpError(400, 'Missing work.');
    const space = spaceOf(config.getWorks(), work, repository);
    if (!space) throw httpError(404, repository ? `Unknown repository "${repository}" in "${work}".` : `Unknown work "${work}".`);
    if (!space.root) throw httpError(404, `"${work}" has no tasks folder of its own.`);
    if (!isDirectory(space.root)) throw httpError(404, `Folder not found: ${space.root}`);
    return space;
  }

  // Every run, this machine's and the other machines', transcripts included.
  const allRuns = () => [...session.listRuns(true), ...remote.listRuns(true)];

  app.get('/api/ai/events', (req, res) => {
    const offs = [];
    const send = eventStream(req, res, () => offs.forEach(off => off()));
    send('snapshot', { runs: allRuns(), commands: remote.listCommands() });
    offs.push(session.subscribe(send), remote.subscribe(send));
  });

  app.get('/api/ai/runs', (req, res) => {
    res.json({ runs: allRuns() });
  });

  // The files dropped to go with a run or with a run's next message, each sent on its own, held until
  // what they go with comes (or UPLOAD_KEEP_MS): key -> { run, name, data, timer }, `run` the run's
  // id, '' for a run not started yet.
  const uploads = new Map();
  const hold = (run) => (req, res) => {
    const name = String(req.query.name || '').trim();
    if (!name) throw httpError(400, 'Missing name.');
    if (!Buffer.isBuffer(req.body)) throw httpError(400, 'Missing file.');
    const key = crypto.randomBytes(8).toString('hex');
    const timer = setTimeout(() => uploads.delete(key), UPLOAD_KEEP_MS);
    timer.unref();
    uploads.set(key, { run: run(req), name, data: req.body, timer });
    res.status(201).json({ key, name, size: req.body.length });
  };
  // Those of the keys given, held for `run`: [{ name, data }]; 400 when one is gone.
  const held = (keys, run) => keys.map((key) => {
    const u = uploads.get(key);
    if (!u || u.run !== run) throw httpError(400, 'A file given with this is no longer here: drop it again.');
    return { name: u.name, data: u.data };
  });
  const letGo = (keys) => {
    for (const key of keys) {
      clearTimeout(uploads.get(key)?.timer);
      uploads.delete(key);
    }
  };

  app.post('/api/ai/file', express.raw({ type: () => true, limit: '50mb' }), hold(() => ''));

  app.post('/api/ai/run', async (req, res) => {
    const body = req.body || {};
    const space = spaceFrom(body);
    const rel = String(body.rel || '');
    const taskDir = taskDirIn(space, rel);
    const taskRef = { work: space.work, repository: space.repository, rel };
    const after = afterOf(body.after);
    const model = modelOf(body.model);
    const keys = Array.isArray(body.files) ? body.files.map(String) : [];
    const given = held(keys, '');
    const where = locate(space) || {};
    if (!where.remote) {
      const run = session.startRun({ space, taskDir, taskRef, after, model, files: given });
      letGo(keys);
      return res.status(201).json({ run: session.publicRun(run, true) });
    }
    // A copy pushed from another machine: run there, with the task's text as it is here.
    if (!where.machine) throw httpError(409, 'This folder is a copy pushed without a machine id; Claude Code cannot run on it.');
    const t = readTaskDir(taskDir);
    const task = { ...taskRef, id: t.id, title: titleOf(t, taskDir), key: `${space.work}/${space.repository || ''}/${rel}` };
    let text = null;
    try { text = fs.readFileSync(path.join(taskDir, TASK_FILE), 'utf8'); } catch (e) { /* a bare folder: the title stands */ }
    const files = { [TASK_FILE]: text, [PROMPT_FILE]: readPrompt(taskDir) };
    // Synced by two machines, the one asked for (`machine`, picked beside the run button) runs it.
    const asked = typeof body.machine === 'string' ? body.machine.trim() : '';
    const target = asked ? (where.machines || []).find(m => m.name === asked) : where.machine;
    if (!target) throw httpError(400, `"${asked}" does not sync this folder.`);
    const run = await remote.startRun({ machine: target.name, task, taskDir, files, after, model, given, window: !onHere(body, target.name) });
    letGo(keys);
    // Started there, where the prompt.txt is emptied too (session.startRun): this copy as well. The
    // run is going whatever comes of it.
    try {
      const edited = synced('edition', space, path.join(taskDir, PROMPT_FILE));
      if (clearPrompt(taskDir, files[PROMPT_FILE])) edited();
    } catch (e) {
      console.error(`Cannot empty the prompt.txt of ${rel}: ${e.message}`);
    }
    res.status(201).json({ run: remote.publicRun(run, true) });
  });

  // A prompt run in a space, on no task: where a task of the space would run (the repository's source
  // folder, else the tasks folder; on the machine a pushed copy came from), and nothing is written.
  app.post('/api/ai/prompt', async (req, res) => {
    const body = req.body || {};
    const space = spaceFrom(body);
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw httpError(400, 'Missing prompt.');
    const text = typeof body.text === 'string' ? body.text : '';
    const after = afterOf(body.after);
    const prompt = buildFreePrompt(body.prompt, text, after);
    const title = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean)[0] || '';
    const ref = { title, work: space.work, repository: space.repository, after, model: modelOf(body.model) };
    const where = locate(space) || {};
    if (!where.remote) {
      let cwd;
      try { cwd = cwdOf(space, space.root); } catch (e) { throw httpError(400, e.message); }
      const run = session.startPrompt({ prompt, cwd, ...ref });
      return res.status(201).json({ run: session.publicRun(run, true) });
    }
    if (!where.machine) throw httpError(409, 'This folder is a copy pushed without a machine id; Claude Code cannot run on it.');
    const asked = typeof body.machine === 'string' ? body.machine.trim() : '';
    const target = asked ? (where.machines || []).find(m => m.name === asked) : where.machine;
    if (!target) throw httpError(400, `"${asked}" does not sync this folder.`);
    const run = await remote.startPrompt({ machine: target.name, prompt, ...ref, window: !onHere(body, target.name) });
    res.status(201).json({ run: remote.publicRun(run, true) });
  });

  // A pasted link or file read by Claude Code, on this machine (its Chrome and Slack logins), into a
  // new task's text; nothing is written. A file is in the body as it is, its name in the query.
  app.post('/api/ai/analyze', express.raw({ type: 'application/octet-stream', limit: '50mb' }), async (req, res) => {
    const name = String(req.query.name || '');
    const args = name ? req.query : req.body || {};
    const url = name ? '' : String(args.url || '').trim();
    if (!name && !/^https?:\/\/\S+$/i.test(url)) throw httpError(400, 'Missing url or file.');
    const log = (text) => {
      try {
        for (const l of String(text).replace(/\s+$/, '').split('\n')) appendLog(logFile, `${new Date().toISOString()} analyze ${l}\n`);
      } catch (e) { /* the log is not worth failing the analysis */ }
    };
    // where it can go: the spaces with a tasks folder, out of the hidden works, each with the
    // descriptions of its origin, work and repository
    const originDesc = new Map((config.getOrigins() || []).map(o => [o.origin, o.description]));
    const works = config.getWorks().filter(w => !w.hidden);
    const pathOf = (s) => [s.origin, s.work, s.repository].filter(Boolean).join('/');
    const spaces = spacesOf(works).filter(s => s.root).map(s => {
      const w = works.find(x => x.work === s.work) || {};
      const r = s.repository ? (w.repositories || []).find(x => x.name === s.repository) || {} : null;
      const description = [originDesc.get(w.origin), w.description, r && r.description].filter(Boolean).join(' / ');
      return { path: pathOf({ origin: w.origin, work: s.work, repository: s.repository }), description, work: s.work, repository: s.repository || '' };
    });
    const open = spaces.find(s => s.work === String(args.work || '') && s.repository === String(args.repository || ''));
    try {
      const r = await analyze({ url, name, data: Buffer.isBuffer(req.body) ? req.body : null, spaces, current: open ? open.path : '', log });
      const picked = spaces.find(s => s.path === r.space);
      res.json({ text: r.text, space: picked ? { work: picked.work, repository: picked.repository } : null });
    } catch (e) {
      log(`failed: ${e.message}`);
      throw httpError(502, e.message);
    }
  });

  // A new task named from its prompt, on this machine (OpenAI, else Claude Code); nothing is written.
  app.post('/api/ai/title', async (req, res) => {
    const body = req.body || {};
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw httpError(400, 'Missing prompt.');
    const log = (text) => {
      try {
        for (const l of String(text).replace(/\s+$/, '').split('\n')) appendLog(logFile, `${new Date().toISOString()} title ${l}\n`);
      } catch (e) { /* the log is not worth failing the naming */ }
    };
    try {
      res.json({ text: await nameTask({ prompt: body.prompt, text: typeof body.text === 'string' ? body.text : '', log }) });
    } catch (e) {
      log(`failed: ${e.message}`);
      throw httpError(502, e.message);
    }
  });

  // The machines Claude Code can be run on from here: those that sync with this server and those whose
  // taskmgrd is connected, by name, each { name, seenAt, online, runner, linked, port } as GET
  // /api/spaces says a machine, and: `linked`, its taskmgrd is connected, so it can be given a tm
  // command (in touch then); `runner`, it runs Claude Code too (AI_RUNNER=1 there), so it can be given
  // a prompt; `port`, the port of the web UI there (null when not known), where a browser on that
  // machine finds it (see src/utils/here.js).
  app.get('/api/ai/machines', (req, res) => {
    const byName = new Map(machines().map(m => [m.name, { ...m, runner: false, linked: false, port: null }]));
    for (const c of remote.connected()) {
      byName.set(c.name, { name: c.name, seenAt: null, ...byName.get(c.name), online: true, runner: c.ai, linked: true, port: c.port });
    }
    res.json({ machines: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)) });
  });

  // Forget a machine that is no longer there (the cross beside it in the Machines dialog): it leaves
  // the list and the folders it synced, which stay here as this server's own. Never refused for a
  // machine that is known: one that is in touch, or comes back later, syncs on as before and is a
  // machine again at its next push or pull (the web UI offers it for those not in touch only).
  app.delete('/api/ai/machines/:name', (req, res) => {
    const name = String(req.params.name || '');
    if (!machines().some(m => m.name === name)) throw httpError(404, `Unknown machine "${name}".`);
    forgetMachine(name);
    res.json({ ok: true });
  });

  app.post('/api/ai/machine/run', async (req, res) => {
    const body = req.body || {};
    const name = String(body.machine || '');
    if (!name) throw httpError(400, 'Missing machine.');
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw httpError(400, 'Missing prompt.');
    // the files given with it: each machine run on gets them, so they are let go by themselves, in time
    const given = held(Array.isArray(body.files) ? body.files.map(String) : [], '');
    const run = await remote.startPrompt({ machine: name, prompt: body.prompt, model: modelOf(body.model), given, window: !onHere(body, name) });
    res.status(201).json({ run: remote.publicRun(run, true) });
  });

  // A tm command on a machine, typed in the Machines dialog as "/restart", or "/exec "ls -la"" (a shell
  // command, run there by `tm exec`): started there by its runner, in a process of its own (the
  // command may restart the runner itself; see utils/tmcommand.js).
  app.post('/api/ai/machine/command', async (req, res) => {
    const body = req.body || {};
    const name = String(body.machine || '');
    if (!name) throw httpError(400, 'Missing machine.');
    const c = await remote.tmCommand(name, body.command);
    res.json({ ok: true, command: c.command, id: c.id });
  });

  app.post('/api/ai/runs/:id/answer', async (req, res) => {
    const id = String(req.params.id);
    const body = req.body || {};
    const pending = String(body.pending || '');
    if (remote.has(id)) return res.json({ run: remote.publicRun(await remote.answerRun(id, pending, body)) });
    res.json({ run: session.publicRun(session.answerRun(id, pending, body)) });
  });

  app.post('/api/ai/runs/:id/file', express.raw({ type: () => true, limit: '50mb' }), hold((req) => String(req.params.id)));

  app.post('/api/ai/runs/:id/continue', async (req, res) => {
    const id = String(req.params.id);
    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt : '';
    const keys = Array.isArray(req.body?.files) ? req.body.files.map(String) : [];
    const files = held(keys, id);
    const after = afterOf(req.body?.after);
    const model = modelOf(req.body?.model);
    if (!prompt.trim() && !files.length) throw httpError(400, 'Missing prompt.');
    const run = remote.has(id) ? remote.publicRun(await remote.continueRun(id, prompt, files, after, model)) : session.publicRun(session.continueRun(id, prompt, files, after, model));
    letGo(keys);
    res.json({ run });
  });

  app.post('/api/ai/runs/:id/stop', async (req, res) => {
    const id = String(req.params.id);
    if (remote.has(id)) return res.json({ run: remote.publicRun(await remote.stopRun(id)) });
    res.json({ run: session.publicRun(session.stopRun(id)) });
  });

  app.delete('/api/ai/runs/:id', async (req, res) => {
    const id = String(req.params.id);
    if (remote.has(id)) await remote.removeRun(id);
    else session.removeRun(id);
    res.json({ ok: true });
  });

  app.delete('/api/ai/commands/:id', (req, res) => {
    remote.removeCommand(String(req.params.id));
    res.json({ ok: true });
  });

  // A run's record in the task folder (see ai/record.js), named as GET /api/task lists them.
  app.get('/api/ai/saved/:folder', (req, res) => {
    const space = spaceFrom(req.query);
    const taskDir = taskDirIn(space, String(req.query.rel || ''));
    res.json({ run: record.readRecord(taskDir, String(req.params.folder)) });
  });

  // Remove a record. A pushed copy's is removed by the machine it came from (the next push would
  // bring it back otherwise), and here as well, so it is gone at once.
  app.delete('/api/ai/saved/:folder', async (req, res) => {
    const space = spaceFrom(req.query);
    const rel = String(req.query.rel || '');
    const taskDir = taskDirIn(space, rel);
    const folder = String(req.params.folder);
    const where = locate(space) || {};
    if (where.remote) {
      if (!where.machine) throw httpError(409, 'This folder is a copy pushed without a machine id; its records cannot be removed from here.');
      await remote.forgetRecord(where.machine.name, { work: space.work, repository: space.repository, rel }, folder);
    }
    record.deleteRecord(taskDir, folder);
    res.json({ ok: true });
  });

  return app;
}

// The routes of the runners (ai/runner.js), mounted before the login guard: `auth` is the sync
// app's check of the token and the machine id (server/sync.js), so a runner counts as its machine
// being in touch, as a push does.
function createAiRunnerApp({ auth }) {
  const app = express.Router();
  app.use('/api/sync/ai', auth, (req, res, next) => {
    if (!req.machine) throw httpError(400, 'Missing X-Machine-Id.');
    next();
  });

  // The commands for the machine, as the browsers give them, for as long as the stream is open.
  app.get('/api/sync/ai/commands', (req, res) => {
    let off = () => {};
    const send = eventStream(req, res, () => off());
    // A runner that does not say whether it runs Claude Code is one from before it said so: it does.
    const port = Number(req.headers['x-web-port']);
    off = remote.connect(req.machine, (command) => send('command', command), () => res.end(), {
      ai: String(req.headers['x-ai-runner'] ?? '1') !== '0',
      port: Number.isInteger(port) && port > 0 && port < 65536 ? port : null
    });
  });

  // The events of the machine's session, and its acks, in order.
  app.post('/api/sync/ai/events', express.json({ limit: '50mb' }), (req, res) => {
    const events = (req.body || {}).events;
    if (!Array.isArray(events)) throw httpError(400, 'Missing events.');
    remote.receive(req.machine, events);
    res.json({ ok: true });
  });

  return app;
}

module.exports = { createAiApp, createAiRunnerApp, isRunnerConnected: remote.isConnected, isMachineLinked: remote.isLinked, openOnMachine: remote.openFolder, codeOnMachine: remote.openCode, newEventOnMachine: remote.newEvent };
