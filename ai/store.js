// What the runs of Claude Code and the tm commands are kept in, on disk: a folder of json files, one
// a thing, named by its id (`<id>.json`), so a restart finds them again (ai/session.js keeps its runs
// in one, ai/remote.js the runs of the other machines and the tm commands given to them; see
// server/ai/ai.js and ai/runner.js for the folders, under data/runs/).
//
// createStore(dir) gives { load, save, later, remove }: load() reads every thing there (a file that
// cannot be read is left out); save(id, get) writes one now and later(id, get) within WAIT_MS, however
// often it is asked meanwhile (a transcript grows with every word), `get()` giving the thing as it is
// then, or null when it is gone; remove(id) deletes one. What waits to be written is written as the
// process exits. An id that could not be a file's name (letters, digits, - and _ only) is not kept.
//
// recent(list, at) is which of a list are kept, and shown: the RECENT_MAX latest, and every one of
// the last RECENT_MS (`at(x)` is when x was last at work, ms).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const WAIT_MS = 2000;
const RECENT_MAX = 10;
const RECENT_MS = 48 * 60 * 60 * 1000;

const isId = (id) => typeof id === 'string' && /^[\w-]+$/.test(id);

function createStore(dir) {
  const waiting = new Map();   // id -> { timer, get }
  const fileOf = (id) => path.join(dir, `${id}.json`);

  function write(id, get) {
    let thing;
    try { thing = get(); } catch (e) { return; }
    if (!thing) return;
    const file = fileOf(id);
    const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(thing) + '\n');
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (err) { /* not there */ }
    }
  }

  function save(id, get) {
    if (!isId(id)) return;
    const w = waiting.get(id);
    if (w) {
      clearTimeout(w.timer);
      waiting.delete(id);
    }
    write(id, get);
  }

  function later(id, get) {
    if (!isId(id)) return;
    const w = waiting.get(id);
    if (w) {
      w.get = get;
      return;
    }
    const entry = { get, timer: null };
    entry.timer = setTimeout(() => {
      waiting.delete(id);
      write(id, entry.get);
    }, WAIT_MS);
    entry.timer.unref();
    waiting.set(id, entry);
  }

  function remove(id) {
    if (!isId(id)) return;
    const w = waiting.get(id);
    if (w) {
      clearTimeout(w.timer);
      waiting.delete(id);
    }
    try { fs.unlinkSync(fileOf(id)); } catch (e) { /* not there */ }
  }

  function load() {
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { return []; }
    const things = [];
    for (const name of names) {
      if (!name.endsWith('.json') || !isId(name.slice(0, -5))) continue;
      try {
        const thing = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        if (thing && typeof thing === 'object' && thing.id === name.slice(0, -5)) things.push(thing);
      } catch (e) { /* half written, or not ours */ }
    }
    return things;
  }

  process.on('exit', () => {
    for (const [id, w] of [...waiting]) {
      clearTimeout(w.timer);
      waiting.delete(id);
      write(id, w.get);
    }
  });

  return { load, save, later, remove };
}

function recent(list, at, now = Date.now()) {
  const latest = new Set([...list].sort((a, b) => at(b) - at(a)).slice(0, RECENT_MAX));
  return list.filter(x => latest.has(x) || now - at(x) <= RECENT_MS);
}

module.exports = { createStore, recent, RECENT_MAX, RECENT_MS };
