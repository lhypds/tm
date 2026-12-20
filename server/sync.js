// Receiving end of taskmgrd (taskmgrd.js): the daemon on the machine that has the tasks pushes its
// taskmgr.json and the tasks of every work and repository here: each task folder of a tasks folder
// whole, task file, attachments and every other file in it (not what is beside the tasks: a file
// right in the tasks folder, or a folder there not named by a task id; see taskEntries in
// utils/task.js). The config is merged into this server's own taskmgr.json,
// each pushed work and repository pointing at its copy of the tasks, which is kept under data/, laid
// out like the origins tree of taskmgr.json:
//
//   data/
//     origins/
//       <origin>/                     "_" for the works without an origin
//         <work>/
//           tasks/                    the work's common tasks (its tasks_path), the folder as it is
//             202508142100 Buy apple/task.txt
//             202508142100 Buy apple/receipt.pdf
//             done/202508142000 Buy orange/task.txt
//           repositories/
//             <repository>/           the repository's tasks (its tasks_path, or the "tasks" folder of its source)
//               202508142200 Fix mail/task.txt
//
// Every request carries `Authorization: Bearer <SYNC_SERVER_TOKEN>`: the same secret is SYNC_SERVER_TOKEN
// in both .env files. Without SYNC_SERVER_TOKEN in this server's .env, pushes are refused (503).
// It also carries `X-Machine-Id` (the MACHINE_ID of the machine, URI-encoded): the time of each
// machine's last request is kept, in memory, so the web UI can show whether it is in touch (see
// machinesInfo, below), and what it pushes and polls is logged to logs/<MACHINE_ID>.log (see machineLog).
// At most MAX_MACHINES machines sync one space (push it, or pull it): the first ones to do so. Any
// other is refused, 409 TOO_MANY_MACHINES, until one of them lets go of it (its pushed taskmgr.json
// no longer lists the space).
//
//   GET /api/sync                                            -> { ok, config, spaces }
//       what is here: the sha1 of the last pushed config, and of each space's last snapshot
//       ("origin/work/repository" -> sha1), so the daemon pushes only what differs.
//   PUT /api/sync/config  { text }                           -> { ok, pruned }
//       merges the config into this server's taskmgr.json (an invalid one is refused; see
//       mergeConfigs), with the pushed tasks_path set to the copies under data/origins/ (see
//       toMirror), and removes, under data/origins/, the origins, works and repositories not in it.
//       A space the pushing machine pushed before and no longer lists (renamed or removed there)
//       is kept, but no longer as that machine's (see machinesInfo).
//   POST /api/sync/blobs  { blobs: [sha1] }                  -> { ok, missing }
//       which of these files the server does not have yet (see the blob store below).
//   PUT /api/sync/blob/<sha1>   (the raw file)               -> { ok }
//       stores one file by the sha1 of its content; refused when the content does not hash to it.
//   PUT /api/sync/space   { origin, work, repository, machine, entries }  -> { ok, files, dirs }
//       brings one space's folder to the snapshot (tasks that changed status moved first), a task
//       the pushing machine did not change since its last sync staying as it is here (`base`, see
//       "what the pushing machine did not change", below): entries are [{ path, content }] for task
//       files (text), [{ path, blob: sha1 }] for every other file, taken from the blob store, and
//       [{ path, dir: true }] for an empty folder, paths relative to the space's folder. When a blob
//       is not in the store, nothing is written and the answer is 409 MISSING_BLOBS { missing }.
//       `machine` (MACHINE_ID of the pushing machine, optional) is remembered as one of the space's
//       machines, shown in the web UI here as where its copy comes from (see machinesInfo, below);
//       409 TOO_MANY_MACHINES when the space already has MAX_MACHINES others.
//   GET /api/sync/pull/config                                -> { ok, text }
//   GET /api/sync/pull/space?origin=&work=&repository=       -> { ok, entries }
//   GET /api/sync/pull/file?origin=&work=&repository=&path=  -> the raw file
//       what `tm pull` reads: this server's taskmgr.json, a space's task folders listed like a push
//       (task files as text, the others by sha1 and size), and one file of it. Nothing is changed,
//       but the pulling machine (X-Machine-Id) counts as one of the space's machines, and is refused
//       (409 TOO_MANY_MACHINES) as a push would be. The space's answer also has `deleted`
//       ({ path: hash }): what was deleted here in the web UI and that machine still has (a list of
//       hashes when the file was also edited here before, see "what was edited here", below).
//   POST /api/sync/pull/deleted  { origin, work, repository, paths }  -> { ok }
//       the pulling machine has deleted those paths too (see "what was deleted here", below).
//
// Attachments go through the blob store, data/.sync-blobs/<sha1>, so that a file the server already
// has (unchanged since the last push, or the same file under a renamed task) is never sent again:
// the daemon asks which blobs are missing, uploads those, then pushes the snapshot, which copies
// each blob into place (never a hard link, see placeBlob). A blob that no space's last snapshot refers to any more is
// removed once it is an hour old (never sooner, so a blob uploaded for a snapshot still on its way
// stays).
//
// Files are written into data/.sync-tmp/ first and renamed into place, so a file is never half
// written; a push cut short leaves the space part done, and the next one finishes it.
// data/.sync-state.json remembers the hashes GET answers with, the blobs each space refers to, and the
// machines that sync each space.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { parseConfig, upgradeRaw, shortPath, normalizeFilters } = require('./config');
const { appendLog } = require('../utils/logfile');
const { STATUS_DIRS, TASK_FOLDER_RE, taskEntries, isSyncSkipped } = require('../utils/task');
const { schedulerStore, isDate } = require('./scheduler');

const ORIGINS_DIR = 'origins';
const NO_ORIGIN_DIR = '_';
const WORK_TASKS_DIR = 'tasks';
const REPOSITORIES_DIR = 'repositories';
const TMP_DIR = '.sync-tmp';
const BLOBS_DIR = '.sync-blobs';
const STATE_FILE = '.sync-state.json';
const BODY_LIMIT = '50mb';           // a snapshot: task texts and the hashes of the other files
const BLOB_LIMIT = '1gb';            // one attachment
const BLOB_KEEP_MS = 60 * 60 * 1000; // how long an unreferenced blob is kept before it is removed
const BLOB_RE = /^[0-9a-f]{40}$/;
const MACHINE_MAX = 80;             // the longest MACHINE_ID kept (longer ones are cut)
const ONLINE_MS = 3 * 60 * 1000;    // how long after its last request a machine counts as in touch
const MAX_MACHINES = 2;             // how many machines may sync one space
const EDITED_MAX = 100;             // how many versions of a file edited here are remembered for a machine

class SyncError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; Object.assign(this, extra || {}); }
}

const sha1 = (text) => crypto.createHash('sha1').update(text).digest('hex');

// The key of a space in the state: names never contain "/" (see server/config.js), so the three
// parts can always be told apart. "" for no origin / the work's common tasks.
function spaceKey({ origin, work, repository }) {
  return [origin || '', work, repository || ''].join('/');
}

// The keys (see spaceKey) of every space of these works (as parseConfig returns them): a work's
// common tasks when it has a tasks folder, and each of its repositories.
function spaceKeys(works) {
  const keys = new Set();
  for (const w of works) {
    if (w.root) keys.add(spaceKey({ origin: w.origin, work: w.work, repository: '' }));
    for (const p of w.repositories) keys.add(spaceKey({ origin: w.origin, work: w.work, repository: p.name }));
  }
  return keys;
}

// A folder name of the mirror: an origin, work or repository name as it is, refused when it is not
// a plain name. (Whether the names stay inside data/origins/ is checked on the whole path, below.)
function segment(name, what) {
  if (typeof name !== 'string' || !name.trim()) throw new SyncError(400, `Missing ${what}.`);
  const s = name.trim();
  if (s === '.' || s === '..' || /[/\0]/.test(s)) throw new SyncError(400, `Invalid ${what} "${name}".`);
  return s;
}

// Does `abs` lie inside the folder `dir`?
const inside = (dir, abs) => abs.startsWith(dir + path.sep);

// Is the folder `abs` one of the copies kept here for taskmgrd, under data/origins/?
const isMirrored = (dataDir, abs) => !!abs && inside(path.join(dataDir, ORIGINS_DIR), path.resolve(abs));

// Where a space is kept: a work's common tasks, or one of its repositories. Always under
// data/origins/, whatever the names are (a "\" is a separator on Windows).
function spaceDir(dataDir, { origin, work, repository }) {
  const parts = [segment(origin || NO_ORIGIN_DIR, 'origin'), segment(work, 'work')];
  if (repository) parts.push(REPOSITORIES_DIR, segment(repository, 'repository'));
  else parts.push(WORK_TASKS_DIR);
  const originsDir = path.join(dataDir, ORIGINS_DIR);
  const target = path.resolve(originsDir, ...parts);
  if (!inside(originsDir, target)) throw new SyncError(400, 'The names must stay inside the data folder.');
  return target;
}

// One snapshot entry checked: a relative path of plain names, and content, blob or dir: true.
function checkEntry(e, i) {
  if (!e || typeof e !== 'object' || typeof e.path !== 'string' || !e.path) throw new SyncError(400, `entries[${i}]: missing path.`);
  const parts = e.path.split('/');
  if (parts.some(s => !s || s === '.' || s === '..' || s.includes('\0'))) throw new SyncError(400, `entries[${i}]: invalid path "${e.path}".`);
  if (e.dir === true) return { rel: path.join(...parts), dir: true };
  if (typeof e.blob === 'string') {
    if (!BLOB_RE.test(e.blob)) throw new SyncError(400, `entries[${i}]: invalid blob "${e.blob}".`);
    return { rel: path.join(...parts), blob: e.blob };
  }
  if (typeof e.content !== 'string') throw new SyncError(400, `entries[${i}]: missing content.`);
  return { rel: path.join(...parts), content: e.content };
}

const blobPath = (dataDir, sha) => path.join(dataDir, BLOBS_DIR, sha);

// A blob put in place: a copy of its own (a copy-on-write clone where the file system can), never a
// hard link. The files are written in place here (the prompt typed in the web UI, a run emptying
// it), and through a link that would change the blob, and every file of the same content with it:
// an empty prompt.txt, once one was typed into, came back with that text in every task.
function placeBlob(from, to) {
  fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
}

// The store and the mirror as hard links left them (see placeBlob): each file under `dir` that
// shares its content with another name gets a copy of its own, and each blob that no longer hashes
// to its name is removed (it is uploaded again when a push needs it).
function unlinkBlobs(dataDir) {
  const own = (abs) => {
    const tmp = `${abs}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.copyFileSync(abs, tmp);
      fs.renameSync(tmp, abs);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  };
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      try {
        if (e.isDirectory()) walk(abs);
        else if (e.isFile() && fs.statSync(abs).nlink > 1) own(abs);
      } catch (err) { /* gone meanwhile */ }
    }
  };
  walk(path.join(dataDir, ORIGINS_DIR));
  try {
    for (const name of fs.readdirSync(path.join(dataDir, BLOBS_DIR))) {
      const abs = path.join(dataDir, BLOBS_DIR, name);
      if (BLOB_RE.test(name) && crypto.createHash('sha1').update(fs.readFileSync(abs)).digest('hex') !== name) fs.rmSync(abs, { force: true });
    }
  } catch (e) { /* no store yet */ }
}

// The tasks of a snapshot (`entries`, by `path` relative to `root`) that `root` has under another
// status folder (todo, done/, pending/, aborted/ beside each other) are moved there first, folder and all,
// so a task marked done, pending or aborted (or back to todo) is moved, not copied anew and the old one
// deleted.
// The same task is the same id (the first word of its folder name), whatever the rest of the name.
// Calls onMove(from, to) for each task moved (its folder before and after, relative to `root`, with
// "/"), onError(path, error) for each that could not be.
function moveTasks(root, entries, { onMove = () => {}, onError = () => {} } = {}) {
  root = path.resolve(root);
  for (const e of entries) {
    const parts = String(e.path).split('/');
    if (parts.pop() !== 'task.txt' || parts.length < 1) continue;
    try {
      const target = path.resolve(root, ...parts);
      if (!inside(root, target)) throw new Error('the path leaves the folder');
      if (fs.existsSync(target)) continue;
      const taskName = parts.pop();
      if (STATUS_DIRS.includes(parts[parts.length - 1])) parts.pop();
      const id = taskName.split(/\s/)[0];
      for (const dir of [null, ...STATUS_DIRS]) {
        const base = path.resolve(root, ...parts, ...(dir ? [dir] : []));
        let names = [];
        try { names = fs.readdirSync(base); } catch (err) { continue; }
        const found = names.find(n => (n === taskName || n.split(/\s/)[0] === id) && fs.existsSync(path.join(base, n, 'task.txt')));
        if (!found) continue;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.renameSync(path.join(base, found), target);
        onMove(path.relative(root, path.join(base, found)).split(path.sep).join('/'), path.relative(root, target).split(path.sep).join('/'));
        break;
      }
    } catch (err) {
      onError(e.path, err);
    }
  }
}

// Bring `target` to the entries, in place: the tasks that changed status are moved first (see
// moveTasks), then each file that differs is written (through data/.sync-tmp/, so a file is never half
// written), and whatever the snapshot does not have is removed. A file placed from the blob store and
// still the same is told by its inode, so the attachments are not read again at every push. Nothing
// is written when a blob is not in the store (409). An entry with keep: true is a file that stays as
// it is here (one edited here, see withoutEdited).
function writeSnapshot(dataDir, target, entries) {
  const list = entries.map(e => {
    const abs = path.resolve(target, e.rel);
    if (!inside(target, abs)) throw new SyncError(400, `Path "${e.rel}" leaves the folder.`);
    return { ...e, abs };
  });
  const missing = [...new Set(list.filter(e => e.blob && !fs.existsSync(blobPath(dataDir, e.blob))).map(e => e.blob))];
  if (missing.length) throw new SyncError(409, `${missing.length} file${missing.length === 1 ? ' is' : 's are'} not on the server yet.`, { code: 'MISSING_BLOBS', missing });

  fs.mkdirSync(target, { recursive: true });
  moveTasks(target, list.map(e => ({ path: e.rel.split(path.sep).join('/') })));

  const tmpRoot = path.join(dataDir, TMP_DIR);
  fs.mkdirSync(tmpRoot, { recursive: true });
  const put = (abs, write) => {
    const tmp = path.join(tmpRoot, crypto.randomBytes(6).toString('hex'));
    try {
      write(tmp);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      // A folder where a file goes (or the other way round) is cleared first.
      if (isDir(abs)) fs.rmSync(abs, { recursive: true, force: true });
      fs.renameSync(tmp, abs);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  };
  let files = 0;
  let dirs = 0;
  for (const e of list) {
    if (e.dir) {
      if (!isDir(e.abs)) {
        fs.rmSync(e.abs, { force: true });
        fs.mkdirSync(e.abs, { recursive: true });
      }
      dirs++;
      continue;
    }
    files++;
    if (e.keep) continue;
    let stat = null;
    try { stat = fs.statSync(e.abs); } catch (err) { /* not there yet */ }
    if (e.blob) {
      const from = blobPath(dataDir, e.blob);
      const blob = fs.statSync(from);
      if (stat && stat.isFile() && ((stat.ino === blob.ino && stat.dev === blob.dev) || (stat.size === blob.size && sha1(fs.readFileSync(e.abs)) === e.blob))) continue;
      put(e.abs, (tmp) => placeBlob(from, tmp));
    } else {
      if (stat && stat.isFile() && fs.readFileSync(e.abs, 'utf8') === e.content) continue;
      put(e.abs, (tmp) => fs.writeFileSync(tmp, e.content, 'utf8'));
    }
  }

  // What the snapshot does not have goes: a file not in it, a folder nothing in it lies under.
  const keepFiles = new Set(list.filter(e => !e.dir).map(e => e.abs));
  const keepDirs = new Set();
  for (const e of list) for (let d = e.dir ? e.abs : path.dirname(e.abs); d !== target && inside(target, d); d = path.dirname(d)) keepDirs.add(d);
  const prune = (dir) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, d.name);
      if (d.isDirectory()) {
        if (keepDirs.has(abs)) prune(abs);
        else fs.rmSync(abs, { recursive: true, force: true });
      } else if (!keepFiles.has(abs)) {
        fs.rmSync(abs, { force: true });
      }
    }
  };
  prune(target);
  return { files, dirs };
}

const isDir = (abs) => {
  try {
    return fs.statSync(abs).isDirectory();
  } catch (e) {
    return false;
  }
};

// Remove, under data/origins/, what the pushed config does not have any more: an origin, a work, the
// tasks folder of a work that has none now, a repository. A folder a work or repository still has
// as its tasks folder (one renamed in taskmgr.json by hand, say), or one such a folder is in, stays.
// Returns what was removed (relative to data/).
function pruneOrigins(dataDir, works) {
  const roots = works.flatMap(w => [w.root, ...w.repositories.map(p => p.root)]).filter(Boolean).map(r => path.resolve(r));
  const expected = new Map();  // origin folder -> work -> { tasks, repositories }
  for (const w of works) {
    const o = w.origin || NO_ORIGIN_DIR;
    if (!expected.has(o)) expected.set(o, new Map());
    expected.get(o).set(w.work, { tasks: !!w.root, repositories: new Set(w.repositories.map(p => p.name)) });
  }
  const subdirs = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name);
    } catch (e) {
      return [];
    }
  };
  const pruned = [];
  const remove = (abs) => {
    if (roots.some(r => r === abs || inside(abs, r))) return;
    fs.rmSync(abs, { recursive: true, force: true });
    pruned.push(path.relative(dataDir, abs).split(path.sep).join('/'));
  };
  const originsDir = path.join(dataDir, ORIGINS_DIR);
  for (const o of subdirs(originsDir)) {
    const worksOf = expected.get(o);
    if (!worksOf) { remove(path.join(originsDir, o)); continue; }
    for (const w of subdirs(path.join(originsDir, o))) {
      const spec = worksOf.get(w);
      const workDir = path.join(originsDir, o, w);
      if (!spec) { remove(workDir); continue; }
      if (!spec.tasks && fs.existsSync(path.join(workDir, WORK_TASKS_DIR))) remove(path.join(workDir, WORK_TASKS_DIR));
      for (const r of subdirs(path.join(workDir, REPOSITORIES_DIR))) {
        if (!spec.repositories.has(r)) remove(path.join(workDir, REPOSITORIES_DIR, r));
      }
    }
  }
  return pruned;
}

// The pushed config (raw, "origins" form) with its folders turned into the copies here: a work with
// common tasks gets the folder of its copy as tasks_path, and so does every repository, whose
// source_path (a folder on the other machine) is left out.
function toMirror(dataDir, pushed) {
  const name = (v, key) => (v && typeof v[key] === 'string' ? v[key].trim() : '');
  for (const g of pushed.origins || []) {
    const origin = name(g, 'origin');
    for (const w of g.works || []) {
      const work = name(w, 'work');
      if (name(w, 'tasks_path')) w.tasks_path = shortPath(spaceDir(dataDir, { origin, work, repository: '' }));
      else delete w.tasks_path;
      for (const p of w.repositories || []) {
        delete p.source_path;
        p.tasks_path = shortPath(spaceDir(dataDir, { origin, work, repository: name(p, 'repository') }));
      }
    }
  }
  return pushed;
}

// The pushed config merged into the one here, both raw and in the "origins" form: an origin, work
// or repository that is only here is kept, one that is only pushed is added. A work in both (by
// name, in the same origin) takes the pushed fields, with its repositories merged the same way (a
// repository in both is the pushed one). A work pushed without common tasks (no tasks_path) loses
// the tasks_path it has here: the pushed one is what the work is, and a pull could not keep the
// folder anyway (its copy under data/origins/ goes with it, see pruneOrigins); unless `ownTasks`
// (origin, work) says the common tasks here are this server's own, synced by no machine (a work
// added here in the web UI): those are not the pushing machine's to remove, and stay. A work pushed
// under another origin than here moves there, as work names are unique across origins. Returns the
// merged raw config. The web UI's list bar filters are merged by mergeFilters, with `baseFilters`,
// what the pushing machine pushed last (undefined the first time).
function mergeConfigs(here, pushed, ownTasks = () => false, baseFilters) {
  const name = (v, key) => (v && typeof v[key] === 'string' ? v[key].trim() : '');
  const merged = { ...here, ...pushed, filters: mergeFilters(here.filters, pushed.filters, baseFilters), origins: (here.origins || []).map(g => ({ ...g, works: [...(g.works || [])] })) };
  for (const g of pushed.origins || []) {
    const origin = name(g, 'origin');
    let target = merged.origins.find(o => name(o, 'origin') === origin);
    if (!target) {
      target = { ...g, works: [] };
      merged.origins.push(target);
    } else if (g.income !== undefined) {
      target.income = g.income;
    }
    for (const w of g.works || []) {
      const work = name(w, 'work');
      for (const o of merged.origins) {
        if (o !== target) o.works = o.works.filter(x => name(x, 'work') !== work);
      }
      const i = target.works.findIndex(x => name(x, 'work') === work);
      if (i < 0) { target.works.push(w); continue; }
      const repositories = [...(target.works[i].repositories || [])];
      for (const p of w.repositories || []) {
        const j = repositories.findIndex(x => name(x, 'repository') === name(p, 'repository'));
        if (j < 0) repositories.push(p);
        else repositories[j] = p;
      }
      const out = { ...target.works[i], ...w, repositories };
      if (!name(w, 'tasks_path') && !ownTasks(origin, work)) delete out.tasks_path;
      target.works[i] = out;
    }
  }
  return merged;
}

// The web UI's list bar filters ({ [space path]: filter }, see server/config.js) of a pushed config
// merged into the ones here. A push sends the machine's whole taskmgr.json whenever anything in it
// changes, so its filters are mostly the ones it had already, and must not put back a filter set
// here in the web UI since: only what the machine changed since its last push (`base`, the filters
// it pushed then) is taken, a filter it reset since being removed here. Without a base (its first
// push) the filters here stay, and the pushed ones are only added for the spaces with none here.
// A config pushed without "filters" changes nothing.
function mergeFilters(here, pushed, base) {
  const mine = normalizeFilters(here);
  if (pushed === undefined) return mine;
  const theirs = normalizeFilters(pushed);
  if (!base) return { ...theirs, ...mine };
  const before = normalizeFilters(base);
  const same = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);
  for (const k of new Set([...Object.keys(before), ...Object.keys(theirs)])) {
    if (same(theirs[k], before[k])) continue;
    if (theirs[k]) mine[k] = theirs[k];
    else delete mine[k];
  }
  return mine;
}

// The MACHINE_ID of a push as kept: one line, trimmed, at most MACHINE_MAX characters; "" for none.
function machineName(v) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\0-\x1f\x7f]/g, ' ').trim().slice(0, MACHINE_MAX);
}

// Constant-time comparison, as for passwords (see server/auth.js).
function tokensMatch(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

// The file name of a machine's log: its MACHINE_ID with what a file name cannot hold replaced; ""
// when nothing is left of it.
function logFileName(id) {
  return String(id || '').replace(/[\/\\:*?"<>|\0-\x1f\x7f]/g, '_').replace(/^\.+/, '').trim();
}

const label = ({ origin, work, repository }) => `${origin ? `${origin} / ` : ''}${work}${repository ? ` / ${repository}` : ''}`;

// Mounts the sync routes. Mount it before the login guard: a push is authorized by the token, not a
// session. `token` is SYNC_SERVER_TOKEN; with none, every push is refused. `readConfig` and
// `writeConfig` read and replace this server's taskmgr.json (see server/config.js). `logsDir` is
// where each machine's log goes (see machineLog); default: logs/ next to data/.
function createSyncApp({ dataDir, logsDir = path.join(dataDir, '..', 'logs'), token, readConfig, writeConfig }) {
  const app = express();
  const enabled = typeof token === 'string' && token.trim() !== '';
  const statePath = path.join(dataDir, STATE_FILE);

  // Whatever a crash left half written: the snapshot folders, and the uploads not yet renamed.
  fs.rmSync(path.join(dataDir, TMP_DIR), { recursive: true, force: true });
  try {
    for (const name of fs.readdirSync(path.join(dataDir, BLOBS_DIR))) {
      if (!BLOB_RE.test(name)) fs.rmSync(path.join(dataDir, BLOBS_DIR, name), { force: true });
    }
  } catch (e) { /* no store yet */ }
  unlinkBlobs(dataDir);

  function readState() {
    try {
      const s = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return {
        config: typeof s.config === 'string' ? s.config : null,
        spaces: s.spaces && typeof s.spaces === 'object' ? s.spaces : {},
        blobs: s.blobs && typeof s.blobs === 'object' ? s.blobs : {},  // space key -> the blobs of its snapshot
        machines: machinesOf(s.machines),  // space key -> the MACHINE_IDs that sync it, the first to first
        deleted: s.deleted && typeof s.deleted === 'object' ? s.deleted : {},  // space key -> what was deleted here (see app.deletion)
        edited: s.edited && typeof s.edited === 'object' ? s.edited : {},  // space key -> what was edited here (see app.edition)
        filters: s.filters && typeof s.filters === 'object' ? s.filters : {}  // MACHINE_ID -> the list bar filters it pushed last (see mergeFilters)
      };
    } catch (e) {
      return { config: null, spaces: {}, blobs: {}, machines: {}, deleted: {}, edited: {}, filters: {} };
    }
  }

  // Remove the blobs no space refers to any more, once they are old enough (see BLOB_KEEP_MS).
  function pruneBlobs(state) {
    const used = new Set(Object.values(state.blobs).flat());
    const dir = path.join(dataDir, BLOBS_DIR);
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (e) {
      return;
    }
    const now = Date.now();
    for (const name of names) {
      if (!BLOB_RE.test(name) || used.has(name)) continue;  // an upload on its way is left alone
      const abs = path.join(dir, name);
      try {
        if (now - fs.statSync(abs).mtimeMs > BLOB_KEEP_MS) fs.rmSync(abs, { force: true });
      } catch (e) { /* gone meanwhile */ }
    }
  }

  // The machines of each space, as read: a state written before a space could have two machines has
  // one MACHINE_ID per space instead of a list.
  function machinesOf(v) {
    const out = {};
    if (!v || typeof v !== 'object') return out;
    for (const [k, m] of Object.entries(v)) {
      const list = (Array.isArray(m) ? m : [m]).filter(x => typeof x === 'string' && x);
      if (list.length) out[k] = list;
    }
    return out;
  }

  // Count `machine` as one of the space's (`key`) machines, in `state`: refused when it is not one yet
  // and the space has MAX_MACHINES already. Returns whether it was added (state to be written).
  function claim(state, key, machine, what) {
    const list = state.machines[key] || [];
    if (!machine || list.includes(machine)) return false;
    if (list.length >= MAX_MACHINES) {
      throw new SyncError(409, `${what} is synced by ${[...list].sort((x, y) => x.localeCompare(y)).join(' and ')} already: at most ${MAX_MACHINES} machines can sync it. Remove it from taskmgr.json on one of them first.`, { code: 'TOO_MANY_MACHINES' });
    }
    state.machines[key] = [...list, machine];
    return true;
  }

  function writeState(state) {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n');
  }

  // MACHINE_ID -> when (ms) that machine last made a request. In memory only: after a restart a machine
  // is in touch again at its next push or poll.
  const seen = new Map();

  // The token and the machine id of a request from taskmgrd, checked and read into req.machine. Also
  // app.auth, for the other routes taskmgrd calls (the runner's, see server/ai/ai.js): the same token, and
  // the machine counts as in touch by them too.
  const auth = (req, res, next) => {
    if (!enabled) return res.status(503).json({ error: 'Sync is off on this server: set SYNC_SERVER_TOKEN in its .env.', code: 'SYNC_OFF' });
    const m = /^Bearer\s+(.+)$/.exec(String(req.headers.authorization || ''));
    if (!m || !tokensMatch(m[1].trim(), token.trim())) return res.status(401).json({ error: 'Wrong sync token.', code: 'INVALID_TOKEN' });
    const raw = String(req.headers['x-machine-id'] || '');
    let id;
    try { id = machineName(decodeURIComponent(raw)); } catch (e) { id = machineName(raw); }
    if (id) seen.set(id, Date.now());
    req.machine = id;
    next();
  };
  app.use('/api/sync', auth);
  app.auth = auth;

  // One line to logs/<MACHINE_ID>.log, the log of what that machine pushes and polls here, in the form
  // of the daemon's own log (see syncLog in push.js): the time, SUCCESS / FAILED / INFO, the message.
  // Like the daemon's log, it is kept under 10 MB (its oldest 2 MB dropped when it grows past that).
  // Nothing is logged for a request without a machine id.
  function machineLog(req, level, message) {
    const name = logFileName(req.machine);
    if (!name) return;
    const file = path.join(logsDir, `${name}.log`);
    const tag = level === 'info' ? 'INFO   ' : level === 'failed' ? 'FAILED ' : 'SUCCESS';
    try {
      appendLog(file, `${new Date().toISOString()} ${tag} ${message}\n`);  // kept under 10 MB (see utils/logfile.js)
    } catch (e) {
      console.error(`cannot write ${file}: ${e.message}`);
    }
  }

  const json = express.json({ limit: BODY_LIMIT });

  // What is here, so the daemon can push only what differs. A space whose folder is gone is left out.
  app.get('/api/sync', (req, res) => {
    const state = readState();
    const spaces = {};
    for (const [key, hash] of Object.entries(state.spaces)) {
      const [origin, work, repository] = key.split('/');
      try {
        if (fs.existsSync(spaceDir(dataDir, { origin, work, repository }))) spaces[key] = hash;
      } catch (e) { /* a key that is not a space: left out */ }
    }
    machineLog(req, 'info', `polled: ${Object.keys(spaces).length} tasks folder${Object.keys(spaces).length === 1 ? '' : 's'} here`);
    res.json({ ok: true, config: state.config, spaces });
  });

  app.put('/api/sync/config', json, (req, res) => {
    const text = (req.body || {}).text;
    if (typeof text !== 'string') throw new SyncError(400, 'Missing text.');
    let pushedWorks;
    try {
      pushedWorks = parseConfig(text, 'the pushed taskmgr.json').works;
    } catch (e) {
      throw new SyncError(400, e.message);
    }
    const pushed = toMirror(dataDir, upgradeRaw(JSON.parse(text)));
    const before = readState();
    const machinesNow = before.machines;
    const ownTasks = (origin, work) => !(machinesNow[spaceKey({ origin, work, repository: '' })] || []).length;
    const filtersKey = req.machine || '';
    const mergedText = JSON.stringify(mergeConfigs(upgradeRaw(JSON.parse(readConfig())), pushed, ownTasks, before.filters[filtersKey]), null, 2) + '\n';
    let parsed;
    try {
      parsed = parseConfig(mergedText, 'taskmgr.json');
      writeConfig(mergedText);
    } catch (e) {
      throw new SyncError(409, `Cannot merge with the taskmgr.json here: ${e.message}`);
    }
    const pruned = pruneOrigins(dataDir, parsed.works);
    const state = readState();
    state.config = sha1(text);
    if (pushed.filters !== undefined) state.filters[filtersKey] = normalizeFilters(pushed.filters);
    const keys = spaceKeys(parsed.works);
    for (const k of Object.keys(state.spaces)) if (!keys.has(k)) { delete state.spaces[k]; delete state.blobs[k]; }
    for (const k of Object.keys(state.machines)) if (!keys.has(k)) delete state.machines[k];
    for (const k of Object.keys(state.edited)) if (!keys.has(k)) delete state.edited[k];
    // A space this machine pushed before and its config no longer lists (a work or repository
    // renamed or removed there) stays here, as one of this server's own (see mergeConfigs), but is
    // no longer this machine's: the machine is forgotten, so the web UI shows the copy as plain
    // "remote", without the dot, and so is the snapshot, so the space is pushed whole should the
    // machine list it again. Its blobs stay referenced, so none is uploaded again then.
    if (req.machine) {
      const pushed = spaceKeys(pushedWorks);
      for (const k of Object.keys(state.machines)) {
        if (!state.machines[k].includes(req.machine) || pushed.has(k)) continue;
        state.machines[k] = state.machines[k].filter(m => m !== req.machine);
        if (!state.machines[k].length) delete state.machines[k];
        delete state.spaces[k];
      }
    }
    writeState(state);
    pruneBlobs(state);
    machineLog(req, 'success', `pushed taskmgr.json${pruned.length ? ` (removed here: ${pruned.join(', ')})` : ''}`);
    res.json({ ok: true, pruned });
  });

  // Which of these blobs are not here yet.
  app.post('/api/sync/blobs', json, (req, res) => {
    const { blobs } = req.body || {};
    if (!Array.isArray(blobs) || blobs.some(b => typeof b !== 'string' || !BLOB_RE.test(b))) throw new SyncError(400, '"blobs" must be an array of sha1 hashes.');
    const missing = [...new Set(blobs)].filter(b => !fs.existsSync(blobPath(dataDir, b)));
    res.json({ ok: true, missing });
  });

  // One file into the blob store, named by the sha1 of its content.
  app.put('/api/sync/blob/:sha', express.raw({ type: () => true, limit: BLOB_LIMIT }), (req, res) => {
    const sha = String(req.params.sha || '');
    if (!BLOB_RE.test(sha)) throw new SyncError(400, `Invalid blob "${sha}".`);
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (crypto.createHash('sha1').update(body).digest('hex') !== sha) throw new SyncError(400, 'The content does not hash to the given sha1.');
    const dir = path.join(dataDir, BLOBS_DIR);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${sha}.${crypto.randomBytes(4).toString('hex')}`);
    try {
      fs.writeFileSync(tmp, body);
      fs.renameSync(tmp, blobPath(dataDir, sha));
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    res.json({ ok: true });
  });

  // ---------- what was deleted here ----------
  //
  // An attachment deleted here (the web UI: a file, or a folder with all in it) is still on the
  // machines that pushed it, and their next push would bring it back. So it is remembered, in the
  // state: deleted[space key][path] = { hash, machines }, the path relative to the space's folder, the
  // hash as a snapshot has it (the sha1 of a file, '' for a folder), and the machines that have not
  // deleted it yet (the space's machines when it was deleted). Until a machine has:
  //   - its push of that path, still as it was deleted, is left out (see withoutDeleted), so the
  //     path stays deleted here; pushed with another content it was changed there, which wins: it
  //     is written, and no longer remembered as deleted;
  //   - its pull is told (GET /api/sync/pull/space, `deleted`), deletes the path there when it is
  //     still what was deleted, and says so (POST /api/sync/pull/deleted), which ends it for that machine.
  // A path a machine pushes after that was put there anew: written, and no longer remembered.

  // To be called before `abs` (a file or a folder of the space, whose folder is `root`) is deleted
  // here: reads what goes, and returns the function to call once it is gone, which remembers it for
  // the machines that sync the space. Nothing is remembered for a space no machine syncs.
  app.deletion = (space, root, abs) => {
    const going = {};
    const rel = (a) => path.relative(root, a).split(path.sep).join('/');
    const walk = (a) => {
      let stat;
      try { stat = fs.lstatSync(a); } catch (e) { return; }
      if (stat.isDirectory()) {
        going[rel(a)] = '';
        for (const name of fs.readdirSync(a)) walk(path.join(a, name));
      } else if (stat.isFile()) {
        try { going[rel(a)] = sha1(fs.readFileSync(a)); } catch (e) { /* not read: not remembered */ }
      }
    };
    walk(abs);
    return () => {
      const state = readState();
      const key = spaceKey(space);
      const machines = state.machines[key] || [];
      if (!machines.length || !Object.keys(going).length) return;
      const deleted = state.deleted[key] || {};
      // A file edited here before (see app.edition) takes along the versions the machines may still
      // have (`had`): a push of one of those is left out as well.
      const edited = state.edited[key] || {};
      for (const p of Object.keys(going)) {
        deleted[p] = { hash: going[p], machines: [...machines] };
        if (edited[p]) { deleted[p].had = edited[p]; delete edited[p]; }
      }
      if (!Object.keys(edited).length) delete state.edited[key];
      state.deleted[key] = deleted;
      writeState(state);
    };
  };

  // A pushed snapshot (`list`, checked entries) of the space `key` without what was deleted here and
  // `machine` has not deleted yet (see above): { list, deleted }, `deleted` being what is still
  // remembered for the space after this push (null: nothing). A folder left with nothing in it by
  // that is kept, empty, as it is here.
  function withoutDeleted(key, machine, list) {
    const gone = readState().deleted[key] || {};
    const deleted = { ...gone };
    if (!Object.keys(deleted).length) return { list, deleted: null };
    const posix = (e) => e.rel.split(path.sep).join('/');
    const left = [];
    const kept = list.filter(e => {
      const p = posix(e);
      const d = deleted[p];
      if (!d) return true;
      const hash = e.dir ? '' : e.blob || sha1(Buffer.from(e.content, 'utf8'));
      const had = (d.had && d.had[machine]) || [];
      if (d.machines.includes(machine) && (d.hash === hash || had.includes(hash))) { left.push(p); return false; }
      delete deleted[p];  // changed there, or put there anew: what is there wins
      return true;
    });
    const dirs = new Set();
    for (const e of kept) for (let d = e.dir ? posix(e) : path.posix.dirname(posix(e)); d !== '.'; d = path.posix.dirname(d)) dirs.add(d);
    for (const p of left) {
      const dir = path.posix.dirname(p);
      if (dir === '.' || dirs.has(dir) || (gone[dir] && gone[dir].hash === '' && gone[dir].machines.includes(machine))) continue;  // not a folder deleted here itself
      dirs.add(dir);
      kept.push({ rel: path.join(...dir.split('/')), dir: true });
    }
    return { list: kept, deleted: Object.keys(deleted).length ? deleted : null };
  }

  // ---------- what was edited here ----------
  //
  // A file written here (the web UI: a task's prompt, an attachment edited or uploaded) is still the
  // old one, or missing, on the machines that sync the space, and a push from one of them that comes
  // before its pull would put the old one back (or, for a new file, remove it). So what the machines
  // may have instead is remembered, in the state: edited[space key][path] = { MACHINE_ID: [hash] },
  // the path relative to the space's folder, the hashes as a snapshot has them (the sha1 of the file;
  // null for no file there), one for each version the file had here before an edit: any of them may
  // be what that machine has, the oldest if it never pulled, a later one if it pulled in between.
  // Until a machine pushes the path as it is here (it has pulled the edit), its push of the path:
  //   - still as one of those versions, leaves the file here as it is (see withoutEdited);
  //   - with another content, was changed there, which wins: it is written, and nothing is
  //     remembered for that machine any more.

  const hashOfFile = (abs) => {
    try {
      return fs.statSync(abs).isFile() ? sha1(fs.readFileSync(abs)) : null;
    } catch (e) {
      return null;
    }
  };

  // To be called before the file `abs` of the space (whose folder is `root`) is written here: reads
  // what it is, and returns the function to call once it is written, which remembers that version
  // for the machines that sync the space. Nothing is remembered for a space no machine syncs, nor
  // when the file is the same after as before. A file put back after it was deleted here (see
  // app.deletion) is no longer a deleted one: what the machines have of it is remembered here instead.
  app.edition = (space, root, abs) => {
    const before = hashOfFile(abs);
    return () => {
      if (hashOfFile(abs) === before) return;
      const state = readState();
      const key = spaceKey(space);
      const machines = state.machines[key] || [];
      if (!machines.length) return;
      const p = path.relative(root, abs).split(path.sep).join('/');
      const edited = state.edited[key] || {};
      const rec = edited[p] || {};
      const gone = (state.deleted[key] || {})[p];
      for (const m of machines) {
        const mine = gone && gone.machines.includes(m) ? [...((gone.had && gone.had[m]) || []), gone.hash] : [before];
        const had = [...new Set([...(rec[m] || []), ...mine])];
        // The oldest stays (what a machine that never pulled has), then the latest ones.
        rec[m] = had.length > EDITED_MAX ? [had[0], ...had.slice(1 - EDITED_MAX)] : had;
      }
      edited[p] = rec;
      state.edited[key] = edited;
      if (gone) {
        delete state.deleted[key][p];
        if (!Object.keys(state.deleted[key]).length) delete state.deleted[key];
      }
      writeState(state);
    };
  };

  // A pushed snapshot (`list`, checked entries) of the space `key`, whose folder is `target`, with
  // the files edited here that `machine` still has an older version of (see above) staying as they
  // are here: { list, edited }, `edited` being what is still remembered for the space after this
  // push (null: nothing). A file made here that the machine does not have yet stays too, while the
  // push still has something else of its folder (the task was not deleted there).
  function withoutEdited(key, machine, target, list) {
    const edited = readState().edited[key];
    if (!edited) return { list, edited: null };
    const posix = (e) => e.rel.split(path.sep).join('/');
    const at = new Map(list.map((e, i) => [posix(e), i]));
    const out = [...list];
    for (const p of Object.keys(edited)) {
      const had = edited[p][machine];
      if (!had) continue;
      const i = at.get(p);
      const e = i === undefined ? null : list[i];
      const pushed = !e ? null : e.dir ? undefined : e.blob || sha1(Buffer.from(e.content, 'utf8'));
      const here = hashOfFile(path.join(target, ...p.split('/')));
      const dir = `${path.posix.dirname(p)}/`;
      if (here !== null && pushed !== here && had.includes(pushed) && (e || list.some(x => posix(x).startsWith(dir)))) {
        const keep = { rel: path.join(...p.split('/')), keep: true };
        if (e) out[i] = keep;
        else out.push(keep);
        continue;
      }
      delete edited[p][machine];  // it has the file as it is here, or changed it there: what is there wins
      if (!Object.keys(edited[p]).length) delete edited[p];
    }
    return { list: out, edited: Object.keys(edited).length ? edited : null };
  }

  // ---------- what the pushing machine did not change ----------
  //
  // What is on a machine wins over what is here, but only what it changed: a push is the machine's
  // whole folder, most of it what it had at its last sync, and that must not undo what was changed
  // here since (a task marked done or edited in the web UI, moved, renamed, deleted or added there,
  // or pushed by another machine). So a push says what the machine and this server last agreed on
  // (`base`, { path: hash }, see server/syncstate.js), and the two are compared a task at a time (a
  // task folder right in the tasks folder or in a status folder, by its id, with all in it):
  //   - a task pushed as it is in the base was not changed there: it stays as it is here, wherever
  //     it is now, and stays deleted when it was deleted here; the machine's pull brings that over;
  //   - a task pushed another way (changed, added, moved or renamed there), or in the base and no
  //     longer pushed (deleted there), is the machine's: written, or removed, as pushed, whatever
  //     was done to it here;
  //   - a task here that is neither pushed nor in the base was made here: it stays.
  // A push without a base (an older tm) is written whole, as before.

  // The id of the task a path of a tasks folder ("/"-separated) is in, '' for none (see taskEntries).
  const taskIdOf = (p) => {
    const parts = p.split('/');
    const name = parts[STATUS_DIRS.includes(parts[0]) ? 1 : 0] || '';
    return TASK_FOLDER_RE.test(name) ? name.slice(0, 12) : '';
  };

  // `list` (the pushed snapshot `pushed`, after withoutDeleted and withoutEdited) with the tasks the
  // machine did not change since `base` as they are in `target`, and the tasks made here kept:
  // { list, left }, `left` being how many tasks of the push were left as they are here.
  function withoutUnchanged(target, pushed, base, list) {
    const posix = (e) => e.rel.split(path.sep).join('/');
    const byTask = (pairs) => {
      const tasks = new Map();  // id -> { path: hash }
      for (const [p, hash] of pairs) {
        const id = taskIdOf(p);
        if (!id) continue;
        if (!tasks.has(id)) tasks.set(id, {});
        tasks.get(id)[p] = hash;
      }
      return tasks;
    };
    const there = byTask(pushed.map(e => [posix(e), e.dir ? '' : e.blob || sha1(Buffer.from(e.content, 'utf8'))]));
    const before = byTask(Object.entries(base).filter(([, hash]) => typeof hash === 'string'));
    const same = (id) => {
      const a = there.get(id);
      const b = before.get(id);
      if (!a || !b) return false;
      const paths = Object.keys(a);
      return paths.length === Object.keys(b).length && paths.every(p => a[p] === b[p]);
    };
    const out = list.filter(e => !same(taskIdOf(posix(e))));
    // Everything in a task folder here, as it is: its files kept, its empty folders too.
    const keep = (rel) => {
      let names;
      try { names = fs.readdirSync(path.join(target, rel)); } catch (e) { return; }
      if (!names.length) out.push({ rel, dir: true });
      for (const name of names) {
        const r = path.join(rel, name);
        if (isDir(path.join(target, r))) keep(r);
        else out.push({ rel: r, keep: true });
      }
    };
    for (const dir of ['', ...STATUS_DIRS]) {
      let names;
      try { names = fs.readdirSync(path.join(target, dir)); } catch (e) { continue; }
      for (const name of names) {
        if (!TASK_FOLDER_RE.test(name) || !isDir(path.join(target, dir, name))) continue;
        const id = name.slice(0, 12);
        if (!same(id) && (there.has(id) || before.has(id))) continue;  // the machine's: as pushed
        keep(path.join(dir, name));
      }
    }
    return { list: out, left: [...there.keys()].filter(same).length };
  }

  app.put('/api/sync/space', json, (req, res) => {
    const { origin = '', work, repository = '', machine, entries, merged, base } = req.body || {};
    if (typeof origin !== 'string' || typeof repository !== 'string') throw new SyncError(400, 'origin and repository must be strings.');
    const target = spaceDir(dataDir, { origin, work, repository });
    if (!Array.isArray(entries)) throw new SyncError(400, '"entries" must be an array.');
    const list = entries.map(checkEntry);
    const key = spaceKey({ origin: origin.trim(), work: work.trim(), repository: repository.trim() });
    claim(readState(), key, machineName(machine), label({ origin, work, repository }));  // refused before anything is written
    if (merged !== true) pullFirst(key, machineName(machine), target, list, label({ origin, work, repository }));
    const kept = withoutDeleted(key, machineName(machine), list);
    const stay = withoutEdited(key, machineName(machine), target, kept.list);
    const mine = base && typeof base === 'object' && !Array.isArray(base) ? withoutUnchanged(target, list, base, stay.list) : { list: stay.list, left: 0 };
    const { files, dirs } = writeSnapshot(dataDir, target, mine.list);
    const state = readState();
    if (kept.deleted) state.deleted[key] = kept.deleted;
    else delete state.deleted[key];
    if (stay.edited) state.edited[key] = stay.edited;
    else delete state.edited[key];
    state.spaces[key] = sha1(JSON.stringify(entries));
    state.blobs[key] = [...new Set(mine.list.filter(e => e.blob).map(e => e.blob))];
    claim(state, key, machineName(machine), label({ origin, work, repository }));
    writeState(state);
    pruneBlobs(state);
    machineLog(req, 'success', `pushed ${label({ origin, work, repository })} (${files} file${files === 1 ? '' : 's'}, ${dirs} empty folder${dirs === 1 ? '' : 's'}${mine.left ? `, ${mine.left} task${mine.left === 1 ? '' : 's'} not changed there left as here` : ''})`);
    res.json({ ok: true, files, dirs, left: mine.left });
  });

  // A push writes the folder as the pushing machine has it, so a task only here would go. That is
  // right once the machine syncs the space, but not for its first push into a folder that has tasks
  // already (a work or repository of the same name added here in the web UI, with tasks made here,
  // or pushed by another machine): that push is refused, PULL_FIRST, while the folder holds a task
  // the snapshot does not have. The machine then merges the two by task id (mergeSpace in push.js:
  // it fetches the tasks here whose id it does not have, with merge=1, see rootOf; a task whose id it
  // has is its own to keep) and pushes again, with `merged: true`, which goes through: the tasks
  // only here are in that snapshot now, and those of an id both had are replaced by the machine's.
  // A `tm pull` there (into an empty folder, say) makes the machine one of the space's as well.
  function pullFirst(key, machine, target, list, what) {
    if (!machine || (readState().machines[key] || []).includes(machine)) return;
    const pushed = new Set(list.map(e => e.rel.split(path.sep).join('/')));
    const walk = (dir, rel) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return false; }
      for (const d of entries) {
        if (isSyncSkipped(d.name)) continue;
        const r = rel ? `${rel}/${d.name}` : d.name;
        if (d.isDirectory() ? walk(path.join(dir, d.name), r) : d.name === 'task.txt' && !pushed.has(r)) return true;
      }
      return false;
    };
    if (walk(target, '')) throw new SyncError(409, `${what} has tasks on the server that this machine does not have: a newer tm merges them when it pushes; or run "tm pull" first.`, { code: 'PULL_FIRST' });
  }

  // ---------- pull: what `tm pull` reads ----------

  // The folder of a space as this server's taskmgr.json has it (a copy of a pushed folder, or a folder
  // of its own), or a 404 when the config does not list it or it has no tasks folder. The pulling
  // machine is counted as one of the space's machines (see claim).
  const spaceOf = (q) => ({ origin: String(q.origin || '').trim(), work: String(q.work || '').trim(), repository: String(q.repository || '').trim() });

  function rootOf(req) {
    const q = req.query;
    const { works } = parseConfig(readConfig(), 'taskmgr.json');
    const origin = String(q.origin || '').trim();
    const work = String(q.work || '').trim();
    const repository = String(q.repository || '').trim();
    const w = works.find(x => x.work === work && (x.origin || '') === origin);
    const root = w && (repository ? (w.repositories.find(p => p.name === repository) || {}).root : w.root);
    if (!root) throw new SyncError(404, `No tasks folder for "${[origin, work, repository].filter(Boolean).join(' / ')}" here.`);
    const state = readState();
    // merge=1: a machine reading the folder to merge it with its own before its first push (see
    // pullFirst); it is counted once that push went through.
    if (q.merge !== '1' && claim(state, spaceKey({ origin, work, repository }), req.machine, label({ origin, work, repository }))) writeState(state);
    return root;
  }

  // The server's taskmgr.json as it is.
  app.get('/api/sync/pull/config', (req, res) => {
    machineLog(req, 'info', 'pulled taskmgr.json');
    res.json({ ok: true, text: readConfig() });
  });

  // The task folders of a space, in the form of a push (what is beside them in the folder is left
  // out, as a push leaves it out; see taskEntries): { path, content } for a task file, { path, blob:
  // sha1, size } for any other file (fetched with /pull/file), { path, dir: true } for an empty folder.
  app.get('/api/sync/pull/space', (req, res) => {
    const root = rootOf(req);
    const listed = [];
    const walk = (dir, rel) => {
      let names;
      try {
        names = fs.readdirSync(dir);
      } catch (e) {
        return;
      }
      let count = 0;
      for (const name of names) {
        if (isSyncSkipped(name)) continue;
        const abs = path.join(dir, name);
        let stat;
        try {
          stat = fs.statSync(abs);
        } catch (e) {
          continue;
        }
        const entryRel = rel ? `${rel}/${name}` : name;
        if (stat.isDirectory()) {
          walk(abs, entryRel);
        } else if (stat.isFile()) {
          try {
            if (name === 'task.txt') {
              listed.push({ path: entryRel, content: fs.readFileSync(abs, 'utf8') });
            } else {
              listed.push({ path: entryRel, blob: crypto.createHash('sha1').update(fs.readFileSync(abs)).digest('hex'), size: stat.size });
            }
          } catch (e) {
            continue;
          }
        } else {
          continue;
        }
        count++;
      }
      if (!count && rel) listed.push({ path: rel, dir: true });
    };
    walk(root, '');
    const entries = taskEntries(listed);
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    machineLog(req, 'info', `pulled ${label(req.query)} (${entries.length} entr${entries.length === 1 ? 'y' : 'ies'})`);
    // What was deleted here and the pulling machine has not deleted yet (see app.deletion): { path: hash }.
    const deleted = {};
    const remembered = readState().deleted[spaceKey(spaceOf(req.query))] || {};
    // A file edited here before it was deleted: the machine may still have an older version of it.
    for (const p of Object.keys(remembered)) {
      if (!remembered[p].machines.includes(req.machine)) continue;
      const had = ((remembered[p].had && remembered[p].had[req.machine]) || []).filter(h => typeof h === 'string');
      deleted[p] = had.length ? [remembered[p].hash, ...had] : remembered[p].hash;
    }
    res.json({ ok: true, entries, deleted });
  });

  // The pulling machine has dealt with these paths deleted here (deleted them there, or did not have
  // them): they are no longer left out of its pushes, nor told to its pulls (see app.deletion).
  app.post('/api/sync/pull/deleted', json, (req, res) => {
    const paths = Array.isArray(req.body && req.body.paths) ? req.body.paths.filter(p => typeof p === 'string') : [];
    const key = spaceKey(spaceOf(req.body || {}));
    const state = readState();
    const deleted = state.deleted[key];
    if (deleted) {
      for (const p of paths) {
        if (!deleted[p]) continue;
        deleted[p].machines = deleted[p].machines.filter(m => m !== req.machine);
        if (!deleted[p].machines.length) delete deleted[p];
      }
      if (!Object.keys(deleted).length) delete state.deleted[key];
      writeState(state);
    }
    res.json({ ok: true });
  });

  // One file of a space, raw. `path` is relative to the space's folder.
  app.get('/api/sync/pull/file', (req, res) => {
    const root = path.resolve(rootOf(req));
    const rel = String(req.query.path || '');
    const parts = rel.split('/');
    if (!rel || parts.some(s => !s || s === '.' || s === '..' || s.includes('\0'))) throw new SyncError(400, `Invalid path "${rel}".`);
    const abs = path.resolve(root, ...parts);
    if (!inside(root, abs)) throw new SyncError(400, 'The path leaves the folder.');
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch (e) {
      throw new SyncError(404, `No file "${rel}".`);
    }
    if (!stat.isFile()) throw new SyncError(404, `No file "${rel}".`);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', stat.size);
    fs.createReadStream(abs).on('error', () => res.destroy()).pipe(res);
  });

  // A refused request answers with its code (and, for MISSING_BLOBS, the blobs to upload).
  app.use('/api/sync', (err, req, res, next) => {
    if (!(err instanceof SyncError)) return next(err);
    machineLog(req, 'failed', `${req.method} ${req.originalUrl.split('?')[0]}: ${err.message}`);
    res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.missing ? { missing: err.missing } : {}) });
  });

  // The machines that sync the space (see spaceKey), by name: [{ name, seenAt, online }],
  // each with its MACHINE_ID, when (ms) it last made a request (null: not since the server started)
  // and whether that was within ONLINE_MS. Empty when the space was never synced or no push or pull
  // said which machine it was. Read from the state file each time, as pushes come in between.
  app.machinesInfo = (space) => [...(readState().machines[spaceKey(space)] || [])].sort((x, y) => x.localeCompare(y)).map(name => {
    const seenAt = seen.get(name) || null;
    return { name, seenAt, online: !!seenAt && Date.now() - seenAt < ONLINE_MS };
  });

  // Every machine that syncs a space here, or made a request since the server started, by name, as
  // machinesInfo says one: [{ name, seenAt, online }].
  app.allMachines = () => {
    const names = new Set([...Object.values(readState().machines).flat(), ...seen.keys()]);
    return [...names].sort((x, y) => x.localeCompare(y)).map(name => {
      const seenAt = seen.get(name) || null;
      return { name, seenAt, online: !!seenAt && Date.now() - seenAt < ONLINE_MS };
    });
  };

  // Forget the machine `name`: it no longer syncs any space (one left without a machine is this
  // server's own from then on, as after a config that no longer lists it, see PUT /api/sync/config),
  // nothing deleted or edited here is remembered for it, nor its filters or when it was last heard
  // from. Should it sync again, it is a machine anew: the snapshots of its spaces are forgotten too,
  // so it pushes them whole and is counted again.
  app.forgetMachine = (name) => {
    const state = readState();
    for (const k of Object.keys(state.machines)) {
      if (!state.machines[k].includes(name)) continue;
      state.machines[k] = state.machines[k].filter(m => m !== name);
      if (!state.machines[k].length) delete state.machines[k];
      delete state.spaces[k];
    }
    for (const [k, gone] of Object.entries(state.deleted)) {
      for (const [p, d] of Object.entries(gone)) {
        if (Array.isArray(d.machines)) d.machines = d.machines.filter(m => m !== name);
        if (d.had) delete d.had[name];
        if (!d.machines || !d.machines.length) delete gone[p];
      }
      if (!Object.keys(gone).length) delete state.deleted[k];
    }
    for (const [k, edited] of Object.entries(state.edited)) {
      for (const [p, rec] of Object.entries(edited)) {
        delete rec[name];
        if (!Object.keys(rec).length) delete edited[p];
      }
      if (!Object.keys(edited).length) delete state.edited[k];
    }
    delete state.filters[name];
    writeState(state);
    seen.delete(name);
  };

  // ---------- the scheduler ----------

  // The scheduler's days (see server/scheduler.js), which every machine shares: they are this
  // server's own days, the ones its web UI shows and writes, so a day pushed by one machine is
  // pulled by the others. A machine tells by the hashes which days differ, and by what it last
  // synced which side changed (see pushScheduler in push.js and pullScheduler in pull.js).
  const scheduler = schedulerStore(dataDir);

  // { days: { date: hash } } of every day that has a file here.
  app.get('/api/sync/scheduler', (req, res) => {
    res.json({ ok: true, days: scheduler.list() });
  });

  // Write the days of `days` ({ date, text, carried? } each) and remove those of `deleted` (dates).
  // Answers the days as they are after it, as GET does.
  app.put('/api/sync/scheduler', json, (req, res) => {
    const body = req.body || {};
    const days = Array.isArray(body.days) ? body.days : [];
    const deleted = Array.isArray(body.deleted) ? body.deleted : [];
    if (days.some(d => !d || !isDate(d.date) || typeof d.text !== 'string' || (d.carried != null && !isDate(d.carried))) || deleted.some(d => !isDate(d))) {
      machineLog(req, 'failed', 'scheduler: invalid days');
      return res.status(400).json({ error: 'Invalid scheduler days.' });
    }
    for (const d of days) scheduler.write({ date: d.date, text: d.text, ...(d.carried ? { carried: d.carried } : {}) });
    for (const date of deleted) scheduler.remove(date);
    if (days.length || deleted.length) machineLog(req, 'success', `pushed scheduler (${days.length} written, ${deleted.length} removed)`);
    res.json({ ok: true, days: scheduler.list() });
  });

  // The days of `dates` as they are here, { date, text, carried? } each; one without a file is left out.
  app.post('/api/sync/pull/scheduler', json, (req, res) => {
    const dates = (Array.isArray((req.body || {}).dates) ? req.body.dates : []).filter(isDate);
    const days = dates.filter(scheduler.has).map(scheduler.read);
    if (days.length) machineLog(req, 'info', `pulled scheduler (${days.length} day${days.length === 1 ? '' : 's'})`);
    res.json({ ok: true, days });
  });

  // Forget the hashes of the pushed snapshots, so the next push sends every space whole: to be called
  // when the tasks are changed here (the web UI), which leaves the copies no longer what was pushed.
  // The blobs each space refers to are kept, so none is uploaded again.
  app.forgetPushed = () => {
    const state = readState();
    if (!Object.keys(state.spaces).length) return;
    state.spaces = {};
    writeState(state);
  };

  return app;
}

module.exports = { createSyncApp, isMirrored, spaceKey, sha1, moveTasks };
