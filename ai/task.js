// Where a task is and what Claude Code is told about it, shared by `tm run` (ai/run.js, in the
// terminal) and the web UI's run button (ai/session.js):
// - the folders of tasks named in taskmgr.json, each a *space* (a work's common tasks, or a
//   repository's), found by name on the command line (resolveSpace) or by work and repository as the
//   task APIs take them (spaceOf);
// - the task folder in one, by id (findTaskDir) or by its path relative to the space (taskDirIn);
// - the first prompt (buildPrompt): the task's task.txt, its prompt.txt when it has one, and the list
//   of its other files, with the task folder's path, then what to do with the changes once the work
//   is done (`after`, the web UI's checkboxes under the prompt: a new branch, commit and push, a pull
//   request, any of them; see AFTER_STEPS); and the folder Claude works in (cwdOf): the repository's source folder
//   for a repository's task, so Claude works on the code, else the task folder. describeRun puts
//   those together for one task.
// Nothing here prints or exits: a problem is thrown as an Error with the message to show.
const fs = require('fs');
const path = require('path');

const {
  TASK_FILE,
  PROMPT_FILE,
  STATUS_DIRS,
  isTaskFolder,
  isSyncSkipped,
  readTaskDir,
  readTasks,
  readPrompt,
  folderId
} = require('../utils/task');
const { resolveConfig } = require('../server/config');

// Quote a path or name for a command shown to the user.
function q(s) {
  return /[\s"'$`\\]/.test(s) ? `"${s.replace(/(["\\$`])/g, '\\$1')}"` : s;
}

function isDirectory(p) {
  try { return fs.statSync(p).isDirectory(); } catch (e) { return false; }
}

function samePath(a, b) {
  const real = (p) => { try { return fs.realpathSync(p); } catch (e) { return path.resolve(p); } };
  return real(a) === real(b);
}

// The spaces of a works list (as config.getWorks() answers it), as { work, repository, label, root,
// sourcePath }: a work's common tasks (repository "", root "" when it has no tasks_path) and each
// repository's.
function spacesOf(works) {
  const spaces = [];
  for (const w of works) {
    spaces.push({ work: w.work, repository: '', label: w.work, root: w.root, sourcePath: '' });
    for (const p of w.repositories) {
      spaces.push({ work: w.work, repository: p.name, label: `${w.work}/${p.name}`, root: p.root, sourcePath: p.sourcePath });
    }
  }
  return spaces;
}

// Every folder of tasks named in taskmgr.json, read now; { spaces: [], error } when the config
// cannot be read.
function configuredSpaces() {
  try {
    return { spaces: spacesOf(resolveConfig().getWorks()), error: null };
  } catch (e) {
    return { spaces: [], error: e.message };
  }
}

// How a space is named on the command line: "work/" for the common tasks of a work (never mistaken
// for a repository), "work/repository" for a repository's.
function spaceArg(s) {
  return s.repository ? `${s.work}/${s.repository}` : `${s.work}/`;
}

// The space the first argument of `tm run` names: a work, a repository, "work/repository" or "work/"
// of taskmgr.json (names first, exactly, then ignoring case), else a folder of tasks that exists (a
// folder named like a work: prefix it, ./work). A folder that is a configured tasks folder is that
// space, so a repository's tasks run in its source folder however the folder is named.
function resolveSpace(arg) {
  const { spaces, error } = configuredSpaces();
  const asDir = path.resolve(arg);

  const slash = arg.indexOf('/');
  const byName = (same) => {
    if (slash >= 0) {
      const work = arg.slice(0, slash).trim();
      const repository = arg.slice(slash + 1).trim();
      return spaces.filter(s => same(s.work, work) && same(s.repository, repository));
    }
    return spaces.filter(s => (same(s.work, arg) && !s.repository) || (s.repository && same(s.repository, arg)));
  };
  let matches = byName((a, b) => a === b);
  if (matches.length === 0) matches = byName((a, b) => a.toLowerCase() === b.toLowerCase());

  if (matches.length > 1) {
    throw new Error(`"${arg}" names ${matches.length} folders of tasks; say which:\n` + matches.map(s => `  tm run ${q(spaceArg(s) + ':<id>')}`).join('\n'));
  }
  if (matches.length === 1) {
    const s = matches[0];
    if (!s.root) {
      const repos = spaces.filter(x => x.work === s.work && x.repository);
      throw new Error(`Work "${s.work}" has no tasks folder of its own (no tasks_path in taskmgr.json).`
        + (repos.length ? ` Its repositories:\n` + repos.map(x => `  tm run ${q(spaceArg(x) + ':<id>')}`).join('\n') : ''));
    }
    return s;
  }

  if (isDirectory(asDir)) {
    return spaces.find(s => s.root && samePath(s.root, asDir))
      || { work: '', repository: '', label: asDir, root: asDir, sourcePath: '' };
  }
  if (error) throw new Error(`${error}\nGive a folder of tasks instead (tm run <folder>:<id>), or fix taskmgr.json with \`tm config\`.`);
  throw new Error(`No work or repository named "${arg}" in taskmgr.json, and no such folder. Works and repositories:\n`
    + spaces.filter(s => s.root).map(s => `  ${s.label}`).join('\n'));
}

// The space of a work and a repository ("" for the work's common tasks), as the web UI's task APIs
// name one, among the works given; null when there is none.
function spaceOf(works, work, repository) {
  return spacesOf(works).find(s => s.work === work && s.repository === (repository || '')) || null;
}

// Every task folder listed in dir, with the subtasks inside each, depth first (status folders included).
function* taskDirsUnder(dir) {
  for (const t of readTasks(dir)) {
    const taskDir = path.dirname(t.path);
    yield taskDir;
    yield* taskDirsUnder(taskDir);
  }
}

// The folder of the task `arg` names in the space: the task (or subtask) with that id or exactly that
// folder name, else a path to a task folder.
function findTaskDir(space, arg) {
  if (!isDirectory(space.root)) throw new Error(`Folder not found: ${space.root}`);
  const found = [];
  for (const d of taskDirsUnder(space.root)) {
    const name = path.basename(d);
    if (folderId(name) === arg || name === arg) found.push(d);
  }
  if (found.length === 1) return found[0];
  if (found.length > 1) {
    const spaceName = space.work ? spaceArg(space) : space.root;
    throw new Error(`${found.length} tasks in ${space.label} have the id ${arg}; give the folder instead:\n`
      + found.map(d => `  tm run ${q(spaceName)} ${q(d)}`).join('\n'));
  }
  const asDir = path.resolve(arg);
  if (isTaskFolder(asDir)) return asDir;
  throw new Error(`No task ${arg} in ${space.label} (${space.root}).`);
}

// The task folder at `rel` (relative to the space's folder, as the task APIs take it) in the space;
// an Error, with a status for the API, when it is outside the space or is no task.
function taskDirIn(space, rel) {
  if (!isDirectory(space.root)) throw httpError(404, `Folder not found: ${space.root}`);
  if (!rel) throw httpError(400, 'Missing task path.');
  const abs = path.resolve(space.root, rel);
  const relToRoot = path.relative(space.root, abs);
  if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) throw httpError(400, 'Path is outside the tasks root.');
  if (!isTaskFolder(abs)) throw httpError(404, 'Task not found.');
  return abs;
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function formatSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

// The task's other files, as the web UI lists them: not task.txt, prompt.txt, dot files, lock or cache
// files (isSyncSkipped) or the status folders (which hold subtasks); a folder that is a task is a
// subtask. Folders first, then by name.
function listFiles(taskDir) {
  let entries;
  try { entries = fs.readdirSync(taskDir, { withFileTypes: true }); } catch (e) { return []; }
  const files = [];
  for (const e of entries) {
    if (e.name === TASK_FILE || e.name === PROMPT_FILE || e.name.startsWith('.') || isSyncSkipped(e.name)) continue;
    if (e.isDirectory() && STATUS_DIRS.includes(e.name)) continue;
    const abs = path.join(taskDir, e.name);
    let size = 0;
    try { size = fs.statSync(abs).size; } catch (err) { /* ignore */ }
    files.push({ name: e.name, isDir: e.isDirectory(), isSubtask: e.isDirectory() && isTaskFolder(abs), size });
  }
  files.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : (a.isDir ? -1 : 1)));
  return files;
}

// A text without its leading and trailing blank lines.
function trimBlank(text) {
  return (text || '').replace(/^(\s*\n)+/, '').replace(/\s+$/, '');
}

// What Claude can be told to do with its changes: the web UI's checkboxes under the prompt, any of
// them or none, in the order they are done. "branch" switches to a new branch before the work (and no
// more: alone, nothing is committed), "push" commits the changes once the work is done and pushes
// them, "pr" opens a pull request then, "merge" merges it (the pull request; without one, the new
// branch into the branch it started from; with neither, nothing). Each does only its own step. Ticked
// together they are one string, in this order, joined by commas ("branch,push", "branch,pr"...).
const AFTER_STEPS = ['branch', 'push', 'pr', 'merge'];

// `after` as given (by the API, say: one step, steps joined by commas, or a list of them): the steps
// of AFTER_STEPS it names, in their order, joined by commas; null when it names none (nothing after).
function afterOf(after) {
  const given = Array.isArray(after) ? after : typeof after === 'string' ? after.split(',') : [];
  const steps = AFTER_STEPS.filter(s => given.some(g => String(g).trim() === s));
  return steps.length ? steps.join(',') : null;
}

// What Claude is told to do with its changes once the work is done, for `after` (see afterOf): ''
// when nothing.
function afterText(after) {
  const steps = (afterOf(after) || '').split(',');
  const branch = steps.includes('branch');
  const push = steps.includes('push');
  const pr = steps.includes('pr');
  const merge = steps.includes('merge');
  const out = [];
  if (branch) out.push('Before you start, create a new branch for this task from the current one and switch to it: do the work on it.');
  if (push) out.push(`When the work is done, commit every change you made with a clear commit message and push ${branch ? 'the branch' : 'the commit to the remote of the current branch'}.`);
  if (pr) out.push(`${push ? 'Then' : 'When the work is done,'} open a pull request for the current branch against ${branch ? 'the branch you started from' : 'the repository\'s default branch'} (\`gh pr create\`), with the task as its description. ${merge ? 'Then merge it (`gh pr merge`), and if it cannot be merged (checks failing, conflicts, not allowed) leave it open and say why.' : 'Do not merge it.'}`);
  // Without a new branch the work stays on the branch the folder is on: on main, master or develop
  // there is nothing to open a pull request from, so there is none (and nothing to merge).
  if (pr && !branch) out.push(`But first check the current branch (\`git branch --show-current\`): if it is main, master or develop, do not open a pull request${merge ? ' and do not merge anything' : ''}, and end your reply by telling the user that no pull request was created because the work is on that branch itself.`);
  else if (merge && branch) out.push(`${push ? 'Then' : 'When the work is done, commit every change you made on the new branch with a clear commit message (do not push it),'} switch back to the branch you started from and merge the new branch into it${push ? ', then push it' : ''}. If it does not merge cleanly, stop and say why.`);
  if (!push && !pr && !merge && branch) out.push('Do not commit the changes.');
  if (push && !pr) out.push('Do not open a pull request.');
  return out.join('\n');
}

// `model` as given (by the API, say): the model claude is run with (an alias, "opus", or a model id,
// "claude-opus-5-5", as `claude --model` takes it), when it looks like one; else null, claude's own
// default.
function modelOf(model) {
  return typeof model === 'string' && /^[A-Za-z0-9][\w.\-[\]]{0,63}$/.test(model) ? model : null;
}

// The first prompt for claude: what to do, the task text, the prompt text, where the files are, and
// what to do with the changes after (`after`: steps of AFTER_STEPS, see afterOf, or null). A blank prompt.txt (the web UI
// makes one as the prompt is opened) counts as none: the task text is what to do. `attached` are the
// paths of the files given with the run (dropped under the prompt in the web UI, see ai/record.js
// beginRun), which claude is told to read.
function buildPrompt(space, task, prompt, taskDir, cwd, after = null, attached = []) {
  if (prompt !== null && !trimBlank(prompt)) prompt = null;
  const where = space.repository
    ? `repository "${space.repository}" of work "${space.work}"`
    : space.work ? `work "${space.work}"` : `folder ${space.root}`;
  const files = listFiles(taskDir);
  const out = [];
  out.push(`Task ${task.id} from tm, the task manager (${where}).`);
  out.push(prompt !== null
    ? 'Do what its prompt says; the task text is the context.'
    : 'Do what the task says.');
  out.push('');
  out.push('## Task (task.txt)');
  out.push(trimBlank(task.details) || '(empty)');
  if (prompt !== null) {
    out.push('');
    out.push('## Prompt (prompt.txt)');
    out.push(trimBlank(prompt) || '(empty)');
  }
  out.push('');
  out.push('## Task folder');
  out.push(taskDir);
  if (files.length) {
    out.push('Its other files (read the ones you need):');
    for (const f of files) {
      const note = f.isSubtask ? 'subtask' : f.isDir ? 'folder' : formatSize(f.size);
      out.push(`- ${f.name}${f.isDir ? '/' : ''} (${note})`);
    }
  } else {
    out.push('It has no other files.');
  }
  if (attached.length) {
    out.push('');
    out.push('## Attached files');
    out.push('Given with the prompt (read them):');
    for (const f of attached) out.push(`- ${f}`);
  }
  if (!samePath(cwd, taskDir)) {
    out.push('');
    out.push(`Working folder: ${cwd}, the source code of the repository.`);
  }
  if (afterText(after)) {
    out.push('');
    out.push('## After');
    out.push(afterText(after));
  }
  return out.join('\n') + '\n';
}

// The first prompt of a run on no task, in a space (the new task dialog's Execute, which makes no
// task): the prompt as typed, then the text typed as the task's, when there is one, as its context,
// then what to do with the changes after (`after`: steps of AFTER_STEPS, see afterOf, or null).
function buildFreePrompt(prompt, text = '', after = null) {
  const out = [trimBlank(prompt)];
  if (trimBlank(text)) out.push('', '## Context', trimBlank(text));
  if (afterText(after)) out.push('', '## After', afterText(after));
  return out.join('\n') + '\n';
}

// The folder Claude works in for a task of the space: the repository's source folder (which must
// exist), else the task folder.
function cwdOf(space, taskDir) {
  if (!space.sourcePath) return taskDir;
  if (!isDirectory(space.sourcePath)) throw new Error(`Source folder of ${space.label} not found: ${space.sourcePath}`);
  return space.sourcePath;
}

// The title of a task: the first line of its text, else its folder name.
function titleOf(task, taskDir) {
  return (task.details || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)[0] || path.basename(taskDir);
}

// Everything a run of Claude Code on the task in taskDir starts from: { task, title, prompt, cwd,
// after, text }, `prompt` the prompt.txt text (null without one), `after` the step asked for once the
// work is done (steps of AFTER_STEPS, see afterOf, or null) and `text` the first prompt for claude. `attached` as in
// buildPrompt.
function describeRun(space, taskDir, after = null, attached = []) {
  const task = readTaskDir(taskDir);
  const prompt = readPrompt(taskDir);
  const cwd = cwdOf(space, taskDir);
  after = afterOf(after);
  return { task, title: titleOf(task, taskDir), prompt, cwd, after, text: buildPrompt(space, task, prompt, taskDir, cwd, after, attached) };
}

module.exports = {
  q,
  isDirectory,
  samePath,
  spacesOf,
  configuredSpaces,
  spaceArg,
  resolveSpace,
  spaceOf,
  taskDirsUnder,
  findTaskDir,
  taskDirIn,
  listFiles,
  AFTER_STEPS,
  afterOf,
  afterText,
  modelOf,
  buildPrompt,
  buildFreePrompt,
  cwdOf,
  titleOf,
  describeRun
};
