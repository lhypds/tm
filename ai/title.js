// A new task's text made from its prompt by Claude Code (the new task dialog's brain beside the
// prompt, and its Create with the text left empty; see server/ai/ai.js POST /api/ai/title): Claude
// reads the prompt and answers a title and a short description, and the dialog gets
//
//   <title>
//   <short description, one short line>
//
// the same shape as a task made from a link or a file (see analyze.js). The title has to be short:
// it is the first row of task.txt, the task's name in every list.
//
// Claude only answers here: it is given no tools at all, and one turn.
const TITLE_MS = 90 * 1000;

const SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'The task title: short, one line, at most about 50 characters (25 for Chinese / Japanese), in the language of the prompt. No trailing period.' },
    summary: { type: 'string', description: 'The short description: one short line, at most about 40 characters (20 for Chinese / Japanese), in the language of the prompt.' }
  },
  required: ['title', 'summary']
};

function promptFor(prompt, text) {
  return [
    'Name the task whose prompt for Claude Code is below. title: what is to be done, short and plain, in the language of the prompt. summary: one short line saying it a little more fully, never a paragraph.',
    'Answer with the structured output only: title and summary.',
    ...(text.trim() ? ['What was typed as the task text so far (keep to it where it helps):', text.trim()] : []),
    'The prompt:',
    prompt.trim()
  ].join('\n\n');
}

const one = (s) => String(s || '').replace(/\s+/g, ' ').trim();

let sdk = null;
const loadSdk = () => (sdk ||= import('@anthropic-ai/claude-agent-sdk'));

// The task text for `prompt` (`text`: what was typed as the task text so far, "" for none): resolves
// to the text, the title on its first line. `log(text)` takes what claude writes to stderr.
async function nameTask({ prompt, text = '', log = () => {} }) {
  const { query } = await loadSdk();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TITLE_MS);
  try {
    const q = query({
      prompt: promptFor(prompt, text),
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
    const title = one(answer && answer.title);
    if (!title) throw new Error('Claude Code gave no title.');
    const summary = one(answer.summary);
    return [title, ...(summary && summary !== title ? [summary] : [])].join('\n');
  } catch (e) {
    if (abort.signal.aborted) throw new Error('Naming the task took too long.');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { nameTask };
