import { request, json, q, sp } from "@utils/api";
import { getHere } from "@utils/here";
import { withModel } from "./model";

// The machine this browser is on, sent with the requests that start a run: a run on that very machine
// opens no terminal window there (the browser shows it already), one on another machine does (see
// ai/window.js). Nothing when it is not known.
const here = () => (getHere() ? { here: getHere() } : {});

// The runs of Claude Code on tasks (server/ai/ai.js): starting one, answering what Claude asks, stopping
// one. The runs themselves arrive live on the event stream (see useRuns). Each request that starts a
// run or goes on with one carries the model picked beside the prompt boxes (see model.js).

// The event stream of every run: GET /api/ai/events.
export const runEventsUrl = "/api/ai/events";

// Start Claude Code on the task at `rel` in the space; resolves to { run } with its transcript (409
// while the task has a run going). `after` is what Claude is told to do with its changes once the
// work is done: "branch" (a new branch), "push" (commit and push), "pr" (a pull request), joined by
// commas (see AfterChecks), or null.
// `machine` names the one of the folder's machines to run on, when it is synced by two (asked of the user then, see RunOnModal; null: the
// server picks, one whose runner is connected). `files` are the keys of the files given with the run
// (see uploadPromptFile), which go into the run's record folder, for Claude to read.
export const startRun = (space, rel, after = null, machine = null, files = []) =>
  request("/api/ai/run", json("POST", { ...sp(space), rel, ...(after ? { after } : {}), ...(machine ? { machine } : {}), ...(files.length ? { files } : {}), ...withModel(), ...here() }));

// Send a File to give with a run about to be started (dropped under the task's prompt): { key, name,
// size }, `key` naming it to startRun. The server holds it until then.
export const uploadPromptFile = (file) =>
  request(`/api/ai/file?${q({ name: file.name || "file" })}`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: file,
  });

// Start Claude Code in the space with `prompt`, on no task and making none (the new task dialog's
// Execute): where a task of the space would run. `text` is the task text typed there, given to Claude
// as context; `after` as in startRun. Resolves to { run } with its transcript.
export const startSpacePrompt = (space, { prompt, text = "", after = null }) =>
  request("/api/ai/prompt", json("POST", { ...sp(space), prompt, text, ...(after ? { after } : {}), ...withModel(), ...here() }));

// The machines Claude Code can be run on from here (those that sync with this server): { machines:
// [{ name, seenAt, online, runner, linked, port }] }, `linked` whether the machine's taskmgrd is
// connected, so it can be given a tm command, `runner` whether it runs Claude Code too, so it can be
// given a prompt, and `port` the port of the web UI there (see @utils/here).
export const getMachines = () => request("/api/ai/machines");

// Forget `machine`: it leaves the machines, and the folders it synced stay as the server's own; it
// is back, syncing as before, at its next push or pull. { ok: true }.
export const forgetMachine = (machine) => request(`/api/ai/machines/${encodeURIComponent(machine)}`, { method: "DELETE" });

// Start Claude Code on `machine` with `prompt` as it is, on no task, in the home folder there;
// resolves to { run } with its transcript (409 when the machine's runner is not connected).
// `files` are the keys of the files given with it (see uploadPromptFile; the same keys can go to
// several machines).
export const startMachineRun = (machine, prompt, files = []) =>
  request("/api/ai/machine/run", json("POST", { machine, prompt, ...(files.length ? { files } : {}), ...withModel(), ...here() }));

// Run a tm command on `machine` ("/restart": `tm restart` there), started by its runner in a process
// of its own; resolves to { ok, command, id } once started (400 when it is not a command that can be run
// this way, 409 when the machine's runner is not connected). What it prints comes over the event
// stream, under that id (see useRuns `commands`).
export const runMachineCommand = (machine, command) => request("/api/ai/machine/command", json("POST", { machine, command }));

// Answer the run's pending question `pending`: { decision: "allow" | "deny" } for a permission,
// { answers: { "<question>": "<answer>" } } for a question. { run }.
export const answerRun = (id, pending, body) => request(`/api/ai/runs/${encodeURIComponent(id)}/answer`, json("POST", { pending, ...body }));

// Go on with a run that is over: `prompt` is the next message of its conversation, `files` the keys
// of the files given with it (see uploadRunFile), `after` what Claude does with its changes once this
// turn is done ("branch", "push", "pr", joined by commas, or null). { run } (409 while it still goes, or when its machine is not
// connected).
export const continueRun = (id, prompt, files = [], after = null) => request(`/api/ai/runs/${encodeURIComponent(id)}/continue`, json("POST", { prompt, files, after, ...withModel() }));

// Send a File to give with the next message of that run: { key, name, size }, `key` naming it to
// continueRun. The server holds it until then; it is written into the turn's folder on the run's machine.
export const uploadRunFile = (id, file) =>
  request(`/api/ai/runs/${encodeURIComponent(id)}/file?${q({ name: file.name || "file" })}`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: file,
  });

export const stopRun = (id) => request(`/api/ai/runs/${encodeURIComponent(id)}/stop`, json("POST", {}));

// Remove a run that is over from the runs kept (its record in the task folder stays), or a tm
// command that is over; the server's `remove` / `commandRemove` event takes it out of the list.
export const deleteRun = (id) => request(`/api/ai/runs/${encodeURIComponent(id)}`, { method: "DELETE" });
export const deleteCommand = (id) => request(`/api/ai/commands/${encodeURIComponent(id)}`, { method: "DELETE" });

// A run's record, kept in the task folder once the run was over (its folder is named in the task's
// `runs`, see getTask): the run with its transcript. { run }.
export const getSavedRun = (space, rel, folder) => request(`/api/ai/saved/${encodeURIComponent(folder)}?${q({ ...sp(space), rel })}`);

// Remove that record (for a copy pushed from another machine, there too). { ok: true }.
export const deleteSavedRun = (space, rel, folder) => request(`/api/ai/saved/${encodeURIComponent(folder)}?${q({ ...sp(space), rel })}`, { method: "DELETE" });

// A link (`url`) or a File pasted into the search box, read by Claude Code on the server into a new
// task: { text, space }, its text (title, short description, a blank line, the body) and the space
// picked for it ({ work, repository }, null for none), `space` the one open here (see ai/analyze.js).
// A Slack link is read as its message, whose URLs are the body. Given up after ANALYZE_WAIT_MS.
const ANALYZE_WAIT_MS = 5 * 60 * 1000;
const at = (space) => (space ? { work: space.work, repository: space.repository || "" } : {});
export const analyzeLink = (url, space) =>
  request("/api/ai/analyze", { ...json("POST", { url, ...at(space) }), signal: AbortSignal.timeout(ANALYZE_WAIT_MS) });
export const analyzeFile = (file, space) =>
  request(`/api/ai/analyze?${q({ name: file.name, ...at(space) })}`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: file,
    signal: AbortSignal.timeout(ANALYZE_WAIT_MS),
  });

// A new task named by Claude Code on the server from its prompt (the new task dialog's brain beside
// the prompt, and its Create with the text left empty): { text }, a short title on the first line and
// a short description under it (see ai/title.js). `text`: what was typed as the task text so far.
// Given up after TITLE_WAIT_MS.
const TITLE_WAIT_MS = 2 * 60 * 1000;
export const nameTask = (prompt, text = "") => request("/api/ai/title", { ...json("POST", { prompt, text }), signal: AbortSignal.timeout(TITLE_WAIT_MS) });
