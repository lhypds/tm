// A new task's text made from its prompt (the new task dialog's brain beside the prompt, and its
// Create with the text left empty; see server/ai/ai.js POST /api/ai/title): the model reads the
// prompt and answers a title and a short description, and the dialog gets
//
//   <title>
//   <short description, one short line>
//
// the same shape as a task made from a link or a file (see analyze.js). The title has to be short:
// it is the first row of task.txt, the task's name in every list.
//
// Asked of OpenAI (OPENAI_API_KEY, in the environment or in the project's .env; the model is
// OPENAI_MODEL, gpt-4.1-mini unless set) when a key is there, so a server with no Claude login names
// tasks too; else of Claude Code, as the runs are, given no tools at all and one turn.
const fs = require('fs');
const path = require('path');

const TITLE_MS = 90 * 1000;
const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const OPENAI_MODEL = 'gpt-4.1-mini';

const SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'The task title: short, one line, at most about 50 characters (25 for Chinese / Japanese), in the language of the prompt. No trailing period.' },
    summary: { type: 'string', description: 'The short description: one short line, at most about 40 characters (20 for Chinese / Japanese), in the language of the prompt.' }
  },
  required: ['title', 'summary'],
  additionalProperties: false
};

const INSTRUCTIONS = 'Name the task whose prompt for Claude Code is given. title: what is to be done, short and plain, in the language of the prompt. summary: one short line saying it a little more fully, never a paragraph. Answer with the structured output only: title and summary.';

function promptFor(prompt, text) {
  return [
    ...(text.trim() ? ['What was typed as the task text so far (keep to it where it helps):', text.trim()] : []),
    'The prompt:',
    prompt.trim()
  ].join('\n\n');
}

const one = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// The text from the model's answer: the title, and the summary under it when it says more.
function textOf(answer) {
  const title = one(answer && answer.title);
  if (!title) throw new Error('The model gave no title.');
  const summary = one(answer.summary);
  return [title, ...(summary && summary !== title ? [summary] : [])].join('\n');
}

// A setting from the environment, else from the project's .env (the server may be started without
// it loaded: pm2 reads .env for its own settings only).
function setting(name) {
  if (process.env[name]) return String(process.env[name]).trim();
  try {
    const m = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').match(new RegExp(`^${name}=(.*)$`, 'm'));
    return m ? m[1].trim().replace(/^["']|["']$/g, '') : '';
  } catch (e) {
    return '';
  }
}

// OpenAI: one chat completion, its answer held to the schema.
async function askOpenAI(key, prompt, text, log) {
  const model = setting('OPENAI_MODEL') || OPENAI_MODEL;
  log(`openai: ${model}`);
  const res = await fetch(OPENAI_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: INSTRUCTIONS },
        { role: 'user', content: promptFor(prompt, text) }
      ],
      response_format: { type: 'json_schema', json_schema: { name: 'task_name', strict: true, schema: SCHEMA } }
    }),
    signal: AbortSignal.timeout(TITLE_MS)
  });
  let body = null;
  try { body = await res.json(); } catch (e) { body = null; }
  if (!res.ok) throw new Error(`OpenAI: ${(body && body.error && body.error.message) || `${res.status} ${res.statusText}`}`);
  const content = body && body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content;
  let answer = null;
  try { answer = JSON.parse(String(content || '')); } catch (e) { answer = null; }
  if (!answer) throw new Error('OpenAI gave no answer.');
  return textOf(answer);
}

let sdk = null;
const loadSdk = () => (sdk ||= import('@anthropic-ai/claude-agent-sdk'));

// Claude Code: one turn, no tools, the answer held to the schema.
async function askClaude(prompt, text, log) {
  const { query } = await loadSdk();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TITLE_MS);
  try {
    const q = query({
      prompt: `${INSTRUCTIONS}\n\n${promptFor(prompt, text)}`,
      options: {
        tools: [],
        maxTurns: 1,
        outputFormat: { type: 'json_schema', schema: SCHEMA },
        abortController: abort,
        title: 'tm title',
        stderr: (d) => log(`claude: ${d}`)
      }
    });
    let result = null;
    for await (const msg of q) if (msg.type === 'result') result = msg;
    if (!result) throw new Error('Claude Code gave no answer.');
    if (result.subtype !== 'success') throw new Error(`Claude Code could not name the task (${result.subtype}).`);
    let answer = result.structured_output;
    if (!answer) {
      try { answer = JSON.parse(String(result.result || '').replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch (e) { answer = null; }
    }
    return textOf(answer);
  } catch (e) {
    if (abort.signal.aborted) throw new Error('Naming the task took too long.');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// The task text for `prompt` (`text`: what was typed as the task text so far, "" for none): resolves
// to the text, the title on its first line. `log(text)` takes what is worth logging on the way.
async function nameTask({ prompt, text = '', log = () => {} }) {
  const key = setting('OPENAI_API_KEY');
  if (key) {
    try {
      return await askOpenAI(key, prompt, text, log);
    } catch (e) {
      if (e && e.name === 'TimeoutError') throw new Error('Naming the task took too long.');
      throw e;
    }
  }
  log('no OPENAI_API_KEY in the environment or .env: asking Claude Code');
  try {
    return await askClaude(prompt, text, log);
  } catch (e) {
    // The usual reason on a server: no claude login there. Said with the way out, as the key is
    // easy to miss (it is read from .env as it is, with no restart).
    throw new Error(`${e.message} (OPENAI_API_KEY is not set in .env, so Claude Code was asked; set it there to name tasks with OpenAI.)`);
  }
}

module.exports = { nameTask };
