// A tm command (`tm restart`, `tm push`...) started from inside a process of tm itself, in a process
// of its own that outlives it: taskmgrd carrying out a command the server's web UI gave its machine
// (the Machines dialog, see ai/runner.js). `tm restart` stops the very process that starts it, and pm2
// kills a stopped app's whole process tree, found by parent pid, so a plain child, detached or not,
// would die half way with it. So the command is never a child of the process that asks for it:
//
//   - on macOS and Windows it runs in a terminal window opened for it (utils/terminal.js), which shows
//     what the command prints as it goes, says how it ended and closes a while later: this file run
//     with --show, by the terminal;
//   - elsewhere, or when no window can be opened, in the background: this file run as a go-between
//     that starts the command detached and exits at once, which leaves it with no parent among tm's
//     processes.
//
// Either way the command itself is `node cli.js <command>`, writing to `logFile` (appended, after a
// line saying what was run and when), and the window only follows that file. On macOS the command is
// detached from the window, so closing the window does not stop it; on Windows it shares the window's
// console (detached, each console program it starts would open a blank window of its own), so closing
// the window ends it.
//
// Each command has an id, and the log says where it begins and how it ended:
//
//   2026-12-06T10:00:00.000Z tm restart [3f9a1c2b4d5e]
//   ...what it prints...
//   2026-12-06T10:00:04.000Z tm restart [3f9a1c2b4d5e] exit 0
//
// so that what it prints can be read back from the log by its id (followTmCommand), by the taskmgrd
// that started it or, after a restart, by the next one (lastTmCommand): the server's Machines dialog
// shows it (see ai/runner.js). The last line is written by a process that waits for the command
// (this file run with --run, the command its child), since nothing else outlives a restart.
//
// `tm exec` is the one command with an argument, the shell command line it runs (`tm exec "ls -la"`,
// typed as `/exec "ls -la"` in the Machines dialog), run in the home folder of the machine's user. The
// argument follows the id on the first line, as a JSON string (one line, whatever it holds):
//
//   2026-12-06T10:00:00.000Z tm exec [3f9a1c2b4d5e] "ls -la"
//
// and goes to the processes of this file as base64 (`arg64`), since the window's command line is
// quoted for AppleScript or cmd.exe on its way (utils/terminal.js), which no text survives as it is.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { StringDecoder } = require('string_decoder');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const POLL_MS = 150;   // how often the window looks at the log
const IDLE_MS = 10 * 60 * 1000;   // a command followed that prints nothing for this long is given up
const LAST_BYTES = 256 * 1024;    // how far back from the log's end the last command is looked for

const newId = () => crypto.randomBytes(6).toString('hex');
const headOf = (command, id, arg = '') => `${new Date().toISOString()} tm ${command} [${id}]${arg ? ` ${JSON.stringify(arg)}` : ''}\n`;
// The line saying how the command `id` ended, wherever it is in a text (the command's last line may
// have had no line end): [whole, how], `how` its exit code or the signal that ended it.
const endOf = (id) => new RegExp(`\\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z tm [a-z]+ \\[${id}\\] exit (\\S+)\\r?\\n`);
const toArg64 = (arg) => Buffer.from(String(arg || ''), 'utf8').toString('base64');
const fromArg64 = (arg64) => Buffer.from(String(arg64 || ''), 'base64').toString('utf8');

// The commands that can be run this way: the ones that do their work and exit, without a terminal.
const TM_COMMANDS = ['restart', 'start', 'stop', 'push', 'pull', 'status', 'exec'];
// Of them, the ones that take an argument, the rest of the line: `exec`, its shell command.
const TM_COMMANDS_WITH_ARG = ['exec'];
const takesArg = (name) => TM_COMMANDS_WITH_ARG.includes(name);

// How a tm command is written: `tm restart`, `tm exec "ls -la"` (the first line of a shell command).
const tmCommandLabel = (name, arg = '') => `tm ${name}${arg ? ` ${JSON.stringify(String(arg).split('\n')[0])}` : ''}`;

// The command of a line typed as "/restart" (or "restart"), or "/exec ls -la": { name, arg }, `arg`
// what follows the name for a command that takes one (`exec`: its shell command, with a pair of
// quotes around it taken off, so `/exec "ls -la"` runs `ls -la`), '' for the others. Null when the
// line is not one of TM_COMMANDS, has an argument the command does not take, or lacks the one it needs.
function parseTmCommand(text) {
  const line = String(text || '').trim().replace(/^\//, '').trimStart();
  const m = /^([a-z]+)(?:\s+([\s\S]*))?$/i.exec(line);
  return m ? tmCommandOf(m[1], unquote((m[2] || '').trim())) : null;
}

// A command already split into its `name` and `arg` (as the runner gets it, see ai/runner.js), as
// parseTmCommand gives it: { name, arg }, or null when the two do not make one of TM_COMMANDS.
function tmCommandOf(name, arg = '') {
  name = String(name || '').toLowerCase();
  arg = String(arg || '').trim();
  if (!TM_COMMANDS.includes(name)) return null;
  if (takesArg(name) ? !arg : arg) return null;
  return { name, arg };
}

// `text` without the pair of quotes (" or ') around the whole of it, when there is one: the quote it
// begins with ends it, and is nowhere else in it unescaped (`"a" && "b"` is left as it is).
function unquote(text) {
  const q = text[0];
  if ((q !== '"' && q !== "'") || text.length < 2 || text[text.length - 1] !== q) return text;
  const inner = text.slice(1, -1);
  const loose = q === '"' ? /(^|[^\\])"/ : /'/;
  return loose.test(inner) ? text : inner;
}

// Start `tm <command>` on its own; returns once it is on its way (how it ends is in `logFile`).
// `terminal` is which terminal the window is on macOS ("terminal" or "iterm") and `closeAfter` the
// seconds it stays after the command (0: until Enter); `warn(message)` is told when no window could
// be opened (the command then runs in the background). `id` names the command in the log (letters,
// digits, - and _; one is made when not given), and `arg` is the command's argument (`exec`: the
// shell command to run). Throws when `command` is not one of TM_COMMANDS, or `arg` does not fit it.
function startTmCommand(command, logFile, { id = newId(), arg = '', terminal = 'terminal', closeAfter = 10, warn = () => {} } = {}) {
  if (!TM_COMMANDS.includes(command)) throw new Error(`"${command}" is not a tm command that can be run this way (${TM_COMMANDS.join(', ')}).`);
  if (!/^[\w-]+$/.test(id)) throw new Error(`"${id}" cannot be the id of a tm command.`);
  arg = String(arg || '');
  if (takesArg(command) && !arg.trim()) throw new Error(`tm ${command} needs a command to run.`);
  if (!takesArg(command) && arg) throw new Error(`tm ${command} takes no argument.`);
  const label = tmCommandLabel(command, arg);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const background = () => {
    const child = spawn(process.execPath, [__filename, command, logFile, id, toArg64(arg)], { cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', (e) => warn(`${label}: cannot start it: ${e.message}`));
    child.unref();
  };
  if (process.platform !== 'darwin' && process.platform !== 'win32') return background();
  const { openTerminal } = require('./terminal');
  openTerminal(`tm ${command}`, [__filename, '--show', command, logFile, terminal, String(closeAfter), id, toArg64(arg)], terminal, (error) => {
    warn(`${label}: ${error}; running it in the background`);
    background();
  });
}

// The command, appending to the log (the file `out` is open on) after the line saying it begins:
// the process that waits for it (see run), which writes how it ended and exits as it did.
function spawnCommand(command, id, arg, out, detached = true) {
  fs.writeSync(out, headOf(command, id, arg));
  return spawn(process.execPath, [__filename, '--run', command, id, toArg64(arg)], { cwd: ROOT, detached, stdio: ['ignore', out, out], windowsHide: true });
}

// The command itself and its last line: `node utils/tmcommand.js --run <command> <id> [arg64]`, its
// output the log. `tm exec` runs in the home folder of the user, as a shell opened on the machine
// would; the others in tm's own folder.
function run(command, id, arg = '') {
  const ended = (how) => {
    try { fs.writeSync(1, `${new Date().toISOString()} tm ${command} [${id}] exit ${how}\n`); } catch (e) { /* nowhere to say it */ }
  };
  const cwd = command === 'exec' ? os.homedir() : ROOT;
  const child = spawn(process.execPath, [path.join(ROOT, 'cli.js'), command, ...(arg ? [arg] : [])], { cwd, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
  child.on('error', (e) => {
    try { fs.writeSync(1, `cannot start tm ${command}: ${e.message}\n`); } catch (err) { /* nowhere to say it */ }
    ended(1);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    ended(signal || code);
    process.exit(code || (signal ? 1 : 0));
  });
}

// The go-between: `node utils/tmcommand.js <command> <logFile> <id> [arg64]`.
function goBetween(command, logFile, id, arg = '') {
  const out = fs.openSync(logFile, 'a');
  const child = spawnCommand(command, id, arg, out);
  child.on('error', (e) => {
    try { fs.writeSync(out, `cannot start tm ${command}: ${e.message}\n`); } catch (err) { /* nowhere to say it */ }
    process.exit(1);
  });
  child.on('spawn', () => {
    child.unref();
    process.exit(0);
  });
}

// The window: `node utils/tmcommand.js --show <command> <logFile> [terminal] [closeAfter] [id] [arg64]`.
// Starts the command and prints what it appends to the log, then how it ended, and closes the window.
function show(command, logFile, terminal = 'terminal', closeAfter = 10, id = newId(), arg = '') {
  const { waitToClose } = require('./terminal');
  const color = !!process.stdout.isTTY && !process.env.NO_COLOR;
  const paint = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const bold = paint(1), dim = paint(2), red = paint(31), green = paint(32);
  process.stdout.on('error', () => process.exit(0));  // the window was closed: the command goes on

  const out = fs.openSync(logFile, 'a');
  let pos = fs.fstatSync(out).size;   // what the log had before is not this command's
  const child = spawnCommand(command, id, arg, out, process.platform !== 'win32');
  pos = Math.min(fs.fstatSync(out).size, pos + Buffer.byteLength(headOf(command, id, arg)));
  const ending = endOf(id);   // the log's line saying how it ended is not shown: the window says it
  process.stdout.write(`${bold(`tm ${command}`)}${arg ? ` ${arg}` : ''}\n\n`);

  let last = '\n';
  const read = fs.openSync(logFile, 'r');
  const buf = Buffer.alloc(64 * 1024);
  const decoder = new StringDecoder('utf8');
  const pump = () => {
    for (;;) {
      let n = 0;
      try { n = fs.readSync(read, buf, 0, buf.length, pos); } catch (e) { return; }
      if (!n) return;
      pos += n;
      const text = decoder.write(buf.subarray(0, n)).replace(ending, '');
      if (!text) continue;
      last = text.slice(-1);
      process.stdout.write(text);
    }
  };
  const timer = setInterval(pump, POLL_MS);
  const end = (code, message) => {
    clearInterval(timer);
    pump();
    process.stdout.write(`${last === '\n' ? '' : '\n'}\n${message}\n`);
    waitToClose({ closeAfter, terminal, dim, dot: process.platform === 'win32' && !process.env.WT_SESSION ? '-' : '·', code });
  };
  child.on('error', (e) => end(1, red(`Cannot start tm ${command}: ${e.message}`)));
  child.on('exit', (code, signal) => end(code || (signal ? 1 : 0), code === 0 ? green(`tm ${command} done.`) : red(`tm ${command} failed (${signal || `exit code ${code}`}).`)));
}

// Follow what the command `id` prints, read from the log from byte `from` on (where the log ended
// before the command, or where its first line is): onText(text) is given it as it comes, whole lines
// at a time, and onEnd(how) how it ended, once: its exit code (0: done), the name of the signal that
// ended it, or null when it printed nothing for IDLE_MS and is given up (its window closed, say).
// Returns the way to stop following.
function followTmCommand(logFile, id, { from = 0, onText = () => {}, onEnd = () => {} } = {}) {
  const decoder = new StringDecoder('utf8');
  const buf = Buffer.alloc(64 * 1024);
  const head = new RegExp(`(^|\\n)\\S+ tm [a-z]+ \\[${id}\\][^\\n]*\\n`);
  const ending = endOf(id);
  let pos = from;
  let rest = '';        // read and not yet given: before the first line, then a line not yet whole
  let begun = false;
  let quietSince = Date.now();
  let timer = null;
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };
  const finish = (how) => {
    stop();
    onEnd(how);
  };
  const pump = () => {
    let fd;
    try { fd = fs.openSync(logFile, 'r'); } catch (e) { fd = null; }
    if (fd !== null) {
      try {
        const size = fs.fstatSync(fd).size;
        if (size < pos) pos = 0;   // the log was cut short (kept under its size, see utils/logfile.js)
        for (;;) {
          const n = fs.readSync(fd, buf, 0, buf.length, pos);
          if (!n) break;
          pos += n;
          rest += decoder.write(buf.subarray(0, n));
          quietSince = Date.now();
        }
      } catch (e) { /* the next look reads on */ } finally {
        fs.closeSync(fd);
      }
    }
    if (!begun) {
      const m = head.exec(rest);
      if (!m) {
        rest = rest.slice(rest.lastIndexOf('\n') + 1);   // only the line being written may yet be its first
      } else {
        begun = true;
        rest = rest.slice(m.index + m[0].length);
      }
    }
    if (begun && rest) {
      const m = ending.exec(rest);
      if (m) {
        if (m.index) onText(rest.slice(0, m.index));
        rest = '';
        const code = /^-?\d+$/.test(m[1]) ? Number(m[1]) : m[1];
        return finish(code);
      }
      const whole = rest.lastIndexOf('\n') + 1;
      if (whole) {
        onText(rest.slice(0, whole));
        rest = rest.slice(whole);
      }
    }
    if (Date.now() - quietSince > IDLE_MS) {
      if (begun && rest) onText(rest);
      finish(null);
    }
  };
  timer = setInterval(pump, POLL_MS);
  return { stop };
}

// The last command the log tells of, looked for in its last LAST_BYTES: { id, command, arg, startedAt
// (ms), from }, `arg` its argument ('' when it has none) and `from` the byte its first line begins at
// (see followTmCommand), or null when there is none.
function lastTmCommand(logFile) {
  let fd;
  try { fd = fs.openSync(logFile, 'r'); } catch (e) { return null; }
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - LAST_BYTES);
    const buf = Buffer.alloc(size - start);
    const n = fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('latin1', 0, n);   // a byte a character: an index is a place in the file
    const re = /(?:^|\n)(\S+) tm ([a-z]+) \[([\w-]+)\]( "(?:[^"\\\n]|\\.)*")?\r?\n/g;
    let last = null;
    for (let m; (m = re.exec(text));) last = m;
    if (!last || !TM_COMMANDS.includes(last[2])) return null;
    let arg = '';
    if (last[4]) {
      try { arg = String(JSON.parse(Buffer.from(last[4].trim(), 'latin1').toString('utf8'))); } catch (e) { arg = ''; }   // the bytes as they were, read as the UTF-8 they are
    }
    return { id: last[3], command: last[2], arg, startedAt: Date.parse(last[1]) || Date.now(), from: start + last.index };
  } catch (e) {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const shown = args[0] === '--show';
  const ran = args[0] === '--run';
  const idOf = (v) => (/^[\w-]+$/.test(v || '') ? v : newId());
  if (ran) {
    if (!TM_COMMANDS.includes(args[1])) process.exit(2);
    run(args[1], idOf(args[2]), fromArg64(args[3]));
  } else {
    const [command, logFile, a, b, c, d] = shown ? args.slice(1) : args;
    if (!TM_COMMANDS.includes(command) || !logFile) process.exit(2);
    if (shown) show(command, logFile, a === 'iterm' ? 'iterm' : 'terminal', Number(b) >= 0 ? Number(b) : 10, idOf(c), fromArg64(d));
    else goBetween(command, logFile, idOf(a), fromArg64(b));
  }
}

module.exports = { TM_COMMANDS, TM_COMMANDS_WITH_ARG, parseTmCommand, tmCommandOf, tmCommandLabel, startTmCommand, followTmCommand, lastTmCommand };
