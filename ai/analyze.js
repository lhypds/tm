// A link or a file turned into a new task's text by Claude Code (the search box's enter on a pasted
// URL or file, see server/ai/ai.js POST /api/ai/analyze): Claude reads it and answers a title, a
// short description and the details, and the web UI opens the new task dialog with
//
//   <title>
//   <short description, one short line>
//
//   <details, one per line>
//
// and in the space Claude picks for it among the works and repositories (`spaces`, each with its
// path and descriptions; the one open in the web UI said as the default).
// A Slack link is read as the message it points to (through a Slack connector of the user's Claude,
// or the user's Chrome where Slack is logged in, claude --chrome), and its details are every URL in
// that message, the Slack link itself first. Another link's details are the link and what is worth
// keeping of the page; a file's, what is worth keeping of it (the file itself is attached to the task).
//
// Claude only reads here: the tools that write or run anything are taken away, and a tool the user's
// settings do not already allow is allowed only when it reads (canUseTool): in Chrome it may look,
// click (Slack's "open in browser") and read the page with a script, never type or press keys.
// Nothing is asked in the browser: the analysis is one-shot, and over in ANALYZE_MS at most.
const fs = require('fs');
const os = require('os');
const path = require('path');

const ANALYZE_MS = 4 * 60 * 1000;
const MAX_TURNS = 30;

// Never given to the analysis, whatever the user's settings allow.
const DISALLOWED = ['Bash', 'PowerShell', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Agent', 'Task'];
const READ_TOOLS = ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'ToolSearch', 'Skill'];
// Claude in Chrome tools that open and read pages; `computer` only for these actions (no typing, no keys).
const CHROME_READ = ['tabs_context_mcp', 'tabs_create_mcp', 'tabs_close_mcp', 'navigate', 'get_page_text', 'read_page', 'find', 'javascript_tool', 'list_connected_browsers', 'select_browser'];
const COMPUTER_ACTIONS = ['screenshot', 'wait', 'scroll', 'scroll_to', 'left_click', 'zoom', 'hover'];

const schemaOf = (paths) => ({
  type: 'object',
  properties: {
    title: { type: 'string', description: 'The task title: short, one line, in the language of the content.' },
    summary: { type: 'string', description: 'The short description: one short line, at most about 40 characters (20 for Chinese / Japanese).' },
    details: { type: 'array', items: { type: 'string' }, description: 'The body lines (see the instructions): for a Slack message every URL in it, one per entry.' },
    ...(paths.length ? { space: { type: 'string', enum: paths, description: 'The path of the space the task goes to.' } } : {})
  },
  required: ['title', 'summary', 'details', ...(paths.length ? ['space'] : [])]
});

const isSlack = (url) => /^https?:\/\/[^/]*slack\.com\//i.test(url);

function canRead(name, input) {
  if (READ_TOOLS.includes(name)) return true;
  const chrome = name.match(/^mcp__claude-in-chrome__(.+)$/);
  if (chrome) return chrome[1] === 'computer' ? COMPUTER_ACTIONS.includes(input?.action) : CHROME_READ.includes(chrome[1]);
  // a Slack connector's reading tools (slack_read_thread, slack_search_public, get_channel_history, ...)
  if (name.startsWith('mcp__') && /slack/i.test(name)) return /(read|get|search|list|fetch|view|history|thread)/i.test(name.split('__').pop());
  return false;
}

// Where the task can go, for Claude to pick: each space's path with its descriptions, the open one marked.
function spacesPart(spaces, current) {
  if (!spaces.length) return '';
  const lines = spaces.map((s) => `- ${s.path}${s.path === current ? ' (open now)' : ''}${s.description ? `: ${s.description}` : ''}`);
  return [
    'space: the space the task belongs in, by its path, from this list (origin / work / repository, with their descriptions). Pick the one the content is about (its project, product, client); when nothing fits better, the one open now' + (current ? '' : ', else the first') + '.',
    lines.join('\n')
  ].join('\n');
}

function promptFor({ url, file, spaces = [], current = '' }) {
  const out = [
    spacesPart(spaces, current),
    'Answer with the structured output only: title, summary (the short description: one short line, never a paragraph), details (the body lines, may be empty)' + (spaces.length ? ' and space.' : '.')
  ].filter(Boolean).join('\n\n');
  if (url && isSlack(url)) {
    return [
      `Read this Slack message and make a task from it: ${url}`,
      'Read it with a Slack connector tool if you have one (search for one with ToolSearch: "slack"); otherwise open the link in Chrome with the Claude in Chrome tools (Slack is logged in there): it first shows a "Redirecting" page, wait for it and, if it asks, click to open it in the browser; then read the message (its text and the href of every link in it) from the page, with get_page_text or by reading the DOM with javascript_tool (read only). Read the message the link points to, with its thread replies when it is a thread.',
      'title: what the message asks for or is about. summary: one line saying it shortly.',
      `details: every URL that appears in the message (and its thread), each once, in the order they appear, as written (no titles); "${url}" itself first.`,
      'Do nothing else in Slack: do not reply, react or post.',
      out
    ].join('\n\n');
  }
  if (url) {
    return [
      `Read this page and make a task from it: ${url}`,
      'Use WebFetch; when the page needs a login or WebFetch cannot read it, open it in Chrome with the Claude in Chrome tools and read the page text.',
      'title: what the page is (an issue, a pull request, an article, a document...) and what is to be done with it. summary: one line saying it shortly.',
      `details: "${url}" first, then a few short lines worth keeping (key points, other important links), or nothing more.`,
      out
    ].join('\n\n');
  }
  return [
    `Read the file ${file} and make a task from it (the file will be attached to the task).`,
    'title: what the file is and what is to be done with it. summary: one line saying it shortly.',
    'details: a few short lines worth keeping (key points, dates, amounts, links in it), or nothing.',
    out
  ].join('\n\n');
}

// The task text from Claude's answer: title, short description, a blank line, then the body, where
// a link is a paragraph of its own (a blank line before and after it), so links stand apart.
const isLink = (line) => /^https?:\/\/\S+$/i.test(line);
function textOf({ title, summary, details }) {
  const one = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const body = (Array.isArray(details) ? details.map(one) : []).filter(Boolean);
  const lines = [];
  body.forEach((line, i) => {
    if (i > 0 && (isLink(line) || isLink(body[i - 1]))) lines.push('');
    lines.push(line);
  });
  return [one(title), one(summary), ...(lines.length ? ['', ...lines] : [])].join('\n');
}

let sdk = null;
const loadSdk = () => (sdk ||= import('@anthropic-ai/claude-agent-sdk'));

// Analyze `url`, or the file of `name` whose content is `data` (a Buffer): resolves to { text, space },
// the new task's text and the path of the space picked for it among `spaces` ([{ path, description }],
// null when none was given). `current`: the path of the space open in the web UI. `log(text)` takes
// what claude writes to stderr.
async function analyze({ url = '', name = '', data = null, spaces = [], current = '', log = () => {} }) {
  const paths = spaces.map((s) => s.path);
  const { query } = await loadSdk();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-analyze-'));
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), ANALYZE_MS);
  try {
    let file = null;
    if (!url) {
      file = path.join(tmp, path.basename(name) || 'file');
      fs.writeFileSync(file, data || Buffer.alloc(0));
    }
    const q = query({
      prompt: promptFor({ url, file, spaces, current }),
      options: {
        cwd: tmp,
        permissionMode: 'default',
        disallowedTools: DISALLOWED,
        canUseTool: async (tool, input) => (canRead(tool, input)
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: 'Only reading is allowed here.' }),
        extraArgs: { chrome: null },
        maxTurns: MAX_TURNS,
        outputFormat: { type: 'json_schema', schema: schemaOf(paths) },
        abortController: abort,
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        title: `tm analyze ${url || name}`,
        stderr: (d) => log(`claude: ${d}`)
      }
    });
    let result = null;
    for await (const msg of q) if (msg.type === 'result') result = msg;
    if (!result) throw new Error('Claude Code gave no answer.');
    if (result.subtype !== 'success') throw new Error(`Claude Code could not analyze it (${result.subtype}).`);
    let answer = result.structured_output;
    if (!answer) {
      try { answer = JSON.parse(String(result.result || '').replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch (e) { answer = null; }
    }
    if (!answer || !String(answer.title || '').trim()) throw new Error('Claude Code gave no title.');
    const space = paths.includes(answer.space) ? answer.space : paths.includes(current) ? current : paths[0] || null;
    return { text: textOf(answer), space };
  } catch (e) {
    if (abort.signal.aborted) throw new Error('The analysis took too long.');
    throw e;
  } finally {
    clearTimeout(timer);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = { analyze, isSlack };
