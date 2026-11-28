import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildExampleFlow } from '../test/helpers';
import { exportAgent } from '../model/export';
import { useEditor } from '../model/store';
import { toWire, type ChatRequest, type ToolCall } from './chatApi';
import { ACCEPTED_NOTE, checkMessage, MAX_STEPS, REJECTED_NOTE, setChatStream, useCopilot } from './copilot';

// The copilot editing the graph: the model's tool calls are applied to the editor,
// the results go back to it, and everything one reply changed undoes in one step.

type Step = { text?: string; calls?: ToolCall[] } | 'hang';

/** A backend that plays the given steps in order, recording each request. */
function scripted(steps: Step[]) {
  const requests: ChatRequest[] = [];
  setChatStream(async (request, onDelta, signal) => {
    requests.push(structuredClone(request));
    const step = steps[requests.length - 1] ?? { text: 'Done.' };
    if (step === 'hang')
      return new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
    if (step.text) onDelta(step.text);
    return step.calls;
  });
  return requests;
}

let n = 0;
const call = (name: string, args: object): ToolCall => ({ id: `call_${++n}`, name, arguments: JSON.stringify(args) });

const addBye = call('add_node', { name: 'bye', task_message: 'Say goodbye.', end: true });
const linkBye = call('add_edge', { from: 'Greeting', function: 'done', description: 'The caller is done.', to: 'bye' });

const editor = () => useEditor.getState();
const copilot = () => useCopilot.getState();
const nodeNames = () => Object.values(editor().draft.nodes).map((n) => n.name);

// These run with auto-accept on: edits land on the graph as they're made. Reviewing them
// first (the default) is tested under "reviewing the copilot's changes".
const autoAccept = () => beforeEach(() => useCopilot.setState({ autoAccept: true }));

describe('copilot editing the graph', () => {
  autoAccept();

  it('applies the tool calls, reports back, and asks again until the model just replies', async () => {
    const requests = scripted([{ text: 'Adding a goodbye.', calls: [addBye] }, { calls: [linkBye] }, { text: 'Added a goodbye branch.' }]);
    await copilot().send('Add a goodbye');

    expect(nodeNames()).toEqual(['Greeting', 'bye']);
    expect(Object.values(editor().draft.edges)).toMatchObject([{ function: 'done', description: 'The caller is done.' }]);
    expect(requests).toHaveLength(3);

    // Each request shows the model the graph as it is by then.
    expect(requests[0].agent).toMatchObject({ nodes: [{ name: 'Greeting' }] });
    expect(requests[1].agent).toMatchObject({ nodes: [{ name: 'Greeting' }, { name: 'bye' }] });

    // ...and carries the earlier steps: the model's calls and what came of them.
    expect(requests[1].messages).toEqual([
      { role: 'user', content: 'Add a goodbye' },
      { role: 'assistant', content: 'Adding a goodbye.', toolCalls: [addBye] },
      {
        role: 'tool',
        toolCallId: addBye.id,
        ok: true,
        summary: 'Added node "bye".',
        content: JSON.stringify({
          ok: true,
          result: 'Added node "bye".',
          issues: [
            'Error in node "Greeting": Task message is required.',
            'Error in node "Greeting": Every branch must end the call: tick "Ends the call", or add an edge to carry on.',
            'Error in node "bye": Not connected to the start node.',
          ],
        }),
      },
    ]);
    expect(copilot()).toMatchObject({ status: 'idle', error: null });
    expect(copilot().messages.at(-1)).toEqual({ role: 'assistant', content: 'Added a goodbye branch.' });
  });

  it('a whole reply is one undo step, however many edits it made', async () => {
    const before = editor().draft;
    scripted([{ calls: [addBye] }, { calls: [linkBye] }, { text: 'Done.' }]);
    await copilot().send('Add a goodbye');

    expect(copilot().lastChange).toBe(editor().draft);
    editor().undo();
    expect(editor().draft).toBe(before);
    editor().redo();
    expect(nodeNames()).toEqual(['Greeting', 'bye']);
  });

  it('your own edit in the middle of a reply is a separate undo step', async () => {
    const before = editor().draft;
    let release = () => {};
    const requests: ChatRequest[] = [];
    setChatStream(async (request) => {
      requests.push(request);
      if (requests.length === 1) return [addBye];
      if (requests.length === 2) {
        await new Promise<void>((r) => (release = r)); // the model is "thinking"
        return [linkBye];
      }
    });
    const sending = copilot().send('Add a goodbye');
    await new Promise((r) => setTimeout(r));
    editor().updateAgent({ name: 'Mine' }); // the user edits while the copilot works
    release();
    await sending;

    editor().undo(); // the copilot's later edit
    expect(Object.keys(editor().draft.edges)).toHaveLength(0);
    expect(editor().draft.name).toBe('Mine');
    editor().undo(); // the user's edit
    editor().undo(); // the copilot's first edit
    expect(editor().draft).toBe(before);
  });

  it('a tool that fails changes nothing and the model is told why', async () => {
    const before = editor().draft;
    const bad = call('delete_node', { name: 'Greeting' });
    const broken: ToolCall = { id: 'call_x', name: 'add_node', arguments: '{"name": ' };
    const requests = scripted([{ calls: [bad, broken] }, { text: 'Sorry, I can\'t.' }]);
    await copilot().send('Delete everything');

    expect(editor().draft).toBe(before);
    expect(requests[1].messages.slice(2)).toEqual([
      expect.objectContaining({ ok: false, summary: 'delete_node: "Greeting" is the start node and can\'t be deleted. Use set_start_node first.' }),
      expect.objectContaining({ ok: false, content: JSON.stringify({ ok: false, error: 'The arguments were not valid JSON.' }) }),
    ]);
    expect(copilot().lastChange).toBeNull(); // nothing to undo
  });

  it(`gives up after ${MAX_STEPS} steps, keeping the edits made`, async () => {
    const steps: Step[] = Array.from({ length: MAX_STEPS + 2 }, (_, i) => ({
      calls: [call('update_agent', { name: `Name ${i}` })],
    }));
    const requests = scripted(steps);
    await copilot().send('Keep renaming');

    expect(requests).toHaveLength(MAX_STEPS);
    expect(editor().draft.name).toBe(`Name ${MAX_STEPS - 1}`);
    expect(copilot()).toMatchObject({ status: 'error', error: expect.stringContaining(`stopped after ${MAX_STEPS} steps`) });
    expect(copilot().lastChange).toBe(editor().draft);
  });

  it('Stop during a later step keeps the edits already made, undoable in one step', async () => {
    const before = editor().draft;
    scripted([{ calls: [addBye] }, 'hang']);
    const sending = copilot().send('Add a goodbye');
    await new Promise((r) => setTimeout(r));
    copilot().stop();
    await sending;

    expect(nodeNames()).toEqual(['Greeting', 'bye']);
    expect(copilot().status).toBe('idle');
    editor().undo();
    expect(editor().draft).toBe(before);
  });

  it('New chat mid-reply stops it, and nothing more is written', async () => {
    scripted([{ calls: [addBye] }, 'hang']);
    const sending = copilot().send('Add a goodbye');
    await new Promise((r) => setTimeout(r));
    copilot().clear();
    await sending;
    expect(copilot()).toMatchObject({ messages: [], status: 'idle', lastChange: null });
  });

  it('replace_agent builds a new agent from scratch', async () => {
    scripted([
      {
        calls: [
          call('replace_agent', {
            agent: {
              name: 'Refills',
              initial_node: 'ask',
              nodes: [
                { name: 'ask', task_messages: [{ role: 'developer', content: 'Ask which prescription.' }], edges: [{ function: 'got_it', description: 'Named it.', target: 'bye' }] },
                { name: 'bye', task_messages: [{ role: 'developer', content: 'Confirm and say bye.' }], end: true },
              ],
            },
          }),
        ],
      },
    ]);
    await copilot().send('Build me a refill agent');
    expect(exportAgent(editor().draft)).toMatchObject({ name: 'Refills', initial_node: 'ask', nodes: [{ name: 'ask' }, { name: 'bye' }] });
  });
});

describe('checking the agent when the copilot is done', () => {
  autoAccept();
  const unconnected = 'Error in node "bye": Not connected to the start node.';

  it('asks the copilot once to fix errors its changes left, and it does', async () => {
    const requests = scripted([{ calls: [addBye] }, { text: 'Added a goodbye.' }, { calls: [linkBye] }, { text: 'Connected it.' }]);
    await copilot().send('Add a goodbye');

    expect(requests).toHaveLength(4);
    expect(requests[2].messages.at(-1)).toEqual({ role: 'check', content: checkMessage([unconnected]), problems: [unconnected] });
    expect(checkMessage([unconnected])).toBe(
      "[Automatic check by the editor] Your changes left the agent with these errors, which weren't there before:\n" +
        `- ${unconnected}\n` +
        'Fix them with your tools, then reply briefly. If one needs a decision from the user, ask them instead.',
    );
    expect(Object.keys(editor().draft.edges)).toHaveLength(1);
    expect(copilot()).toMatchObject({ status: 'idle', leftProblems: [] });
    expect(copilot().messages.at(-1)).toEqual({ role: 'assistant', content: 'Connected it.' });
  });

  it('says what is still broken if the fix attempt fails, without asking again', async () => {
    const requests = scripted([{ calls: [addBye] }, { text: 'Added a goodbye.' }, { text: 'I left it for you.' }, { text: 'never asked' }]);
    await copilot().send('Add a goodbye');

    expect(requests).toHaveLength(3); // one nudge only
    expect(copilot()).toMatchObject({ status: 'idle', leftProblems: [unconnected] });
    expect(copilot().messages.at(-1)).toEqual({ role: 'assistant', content: 'I left it for you.' });
  });

  it("doesn't hold the copilot to errors that were there before it started", async () => {
    // A fresh agent: Greeting has no task message and no way to end the call.
    const requests = scripted([{ calls: [call('update_agent', { persona: 'Be brief.' })] }, { text: 'Done.' }]);
    await copilot().send('Make the persona brief');
    expect(requests).toHaveLength(2);
    expect(copilot().leftProblems).toEqual([]);
  });

  it('only checks when the copilot changed something', async () => {
    const requests = scripted([{ text: 'Nodes are steps.' }]);
    await copilot().send('What is a node?');
    expect(requests).toHaveLength(1);
  });

  it('the check reaches the model as a user message', () => {
    expect(toWire([{ role: 'check', content: 'Fix it.', problems: ['x'] }])).toEqual([{ role: 'user', content: 'Fix it.' }]);
  });
});

describe('copilot simulating calls', () => {
  afterEach(() => vi.unstubAllGlobals());

  const simulate = (calls: object[]) => call('simulate_calls', { calls });
  const ndjson = (events: object[]) => new Response(events.map((e) => JSON.stringify(e) + '\n').join(''));

  it('runs the calls against the agent on screen and gives the model the results, without changing the agent', async () => {
    buildExampleFlow();
    const agent = exportAgent(editor().draft);
    const before = editor().draft;
    const bodies: unknown[] = [];
    const progress: (string | null)[] = [];
    const unsubscribe = useCopilot.subscribe((s) => {
      if (progress.at(-1) !== s.progress) progress.push(s.progress);
    });
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string));
      return ndjson([
        { type: 'node', node: 'greeting' },
        { type: 'agent', text: 'Hello.' },
        { type: 'caller', text: 'Bye.' },
        { type: 'end', reason: 'caller_hung_up' },
      ]);
    });
    const test = simulate([
      { name: 'Hangs up', scenario: 'You hang up at once.', expected: 'Says goodbye.' },
      { name: 'Also hangs up', scenario: 'You hang up too.', expected: 'Says goodbye.' },
    ]);
    const requests = scripted([{ text: 'Running two calls.', calls: [test] }, { text: 'Both callers hung up straight away.' }]);

    await copilot().send('Test the agent');
    unsubscribe();

    expect(bodies).toEqual([
      { agent, scenario: 'You hang up at once.' },
      { agent, scenario: 'You hang up too.' },
    ]);
    expect(progress).toEqual([null, 'Simulating 2 calls… (0 of 2 done)', 'Simulating 2 calls… (1 of 2 done)', 'Simulating 2 calls… (2 of 2 done)', null]);
    const result = copilot().messages.find((m) => m.role === 'tool')!;
    expect(result).toMatchObject({ ok: true, summary: 'Simulated 2 calls.', simulations: [{ name: 'Hangs up' }, { name: 'Also hangs up' }] });
    // The model gets the outcome and transcript of each call, but not the panel's copy.
    expect(toWire(requests[1].messages).at(-1)).toEqual({ role: 'tool', tool_call_id: test.id, content: (result as { content: string }).content });
    expect(JSON.parse((result as { content: string }).content).calls[0]).toMatchObject({
      outcome: 'the caller hung up',
      transcript: 'Agent: Hello.\nCaller: Bye.',
    });
    // Nothing changed, so there's nothing to undo.
    expect(editor().draft).toBe(before);
    expect(copilot()).toMatchObject({ status: 'idle', lastChange: null, progress: null });
  });

  it("won't run an agent with errors, and says which", async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    scripted([{ calls: [simulate([{ name: 'x', scenario: 'You call.', expected: 'y' }])] }, { text: 'It needs fixing first.' }]);

    await copilot().send('Test the agent');
    expect(fetch).not.toHaveBeenCalled();
    expect(copilot().messages.find((m) => m.role === 'tool')).toMatchObject({
      ok: false,
      summary: expect.stringMatching(/^simulate_calls: The agent has errors, so it can't run until they're fixed: Error in node "Greeting"/),
    });
  });
});

describe("reviewing the copilot's changes (the default)", () => {
  const rename = (to: string) => call('update_agent', { name: to });

  it('proposes its edits instead of making them: the agent stays as it was, the model sees the proposal', async () => {
    const before = editor().draft;
    const requests = scripted([{ calls: [addBye] }, { calls: [linkBye] }, { text: 'Ready for review.' }]);
    await copilot().send('Add a goodbye');

    expect(editor().draft).toBe(before); // nothing applied yet
    expect(editor().past).toHaveLength(0);
    const { proposal } = copilot();
    expect(proposal!.before).toBe(before);
    expect(Object.values(proposal!.after.nodes).map((n) => n.name)).toEqual(['Greeting', 'bye']);
    // Each step shows the model the proposal so far, and says the user reviews changes.
    expect(requests[1].agent).toMatchObject({ nodes: [{ name: 'Greeting' }, { name: 'bye' }] });
    expect(requests.every((r) => r.review === true)).toBe(true);
    expect(copilot()).toMatchObject({ status: 'idle', lastChange: null });
  });

  it('accepting applies the whole proposal as one undo step, and tells the copilot', async () => {
    const before = editor().draft;
    const requests = scripted([{ calls: [addBye, linkBye] }, { text: 'Ready.' }, { text: 'Thanks.' }]);
    await copilot().send('Add a goodbye');
    const proposed = copilot().proposal!.after;

    copilot().accept();
    expect(editor().draft).toBe(proposed);
    expect(copilot().proposal).toBeNull();
    expect(copilot().messages.at(-1)).toEqual({
      role: 'review',
      accepted: true,
      content: `${ACCEPTED_NOTE}\n- Added node "bye".\n- Added edge "done" from "Greeting" to "bye".`,
    });
    // "Undo these changes" (or one ⌘Z) takes it all back.
    expect(copilot().lastChange).toBe(proposed);
    editor().undo();
    expect(editor().draft).toBe(before);

    // The copilot hears about it with the next message.
    await copilot().send('Next');
    expect(toWire(requests[2].messages).at(-2)).toEqual({ role: 'user', content: copilot().messages.at(-3)!.content });
  });

  it('rejecting drops the proposal and tells the copilot', async () => {
    const before = editor().draft;
    scripted([{ calls: [rename('Proposed')] }, { text: 'Renamed.' }]);
    await copilot().send('Rename it');
    copilot().reject();

    expect(editor().draft).toBe(before);
    expect(copilot().proposal).toBeNull();
    expect(copilot().messages.at(-1)).toEqual({ role: 'review', accepted: false, content: REJECTED_NOTE });
  });

  it('a later message refines the same proposal, still measured from the agent as it was', async () => {
    const before = editor().draft;
    const requests = scripted([{ calls: [addBye] }, { text: 'Added bye.' }, { calls: [linkBye] }, { text: 'Linked it.' }]);
    await copilot().send('Add a goodbye node');
    await copilot().send('Now link it');

    expect(requests[2].agent).toMatchObject({ nodes: [{ name: 'Greeting' }, { name: 'bye' }] }); // builds on the proposal
    expect(copilot().proposal!.before).toBe(before);
    expect(Object.values(copilot().proposal!.after.edges)).toMatchObject([{ function: 'done' }]);
    expect(editor().draft).toBe(before);
  });

  it("won't accept if the agent was changed meanwhile, and says why", async () => {
    scripted([{ calls: [rename('Proposed')] }, { text: 'Renamed.' }]);
    await copilot().send('Rename it');
    editor().updateAgent({ name: 'Mine' });

    copilot().accept();
    expect(editor().draft.name).toBe('Mine');
    expect(copilot().proposal).not.toBeNull();
    expect(copilot().reviewError).toMatch(/changed while these changes were waiting/);
  });

  it('edits that cancel each other out leave nothing to review', async () => {
    scripted([{ calls: [rename('Other'), rename('New agent')] }, { text: 'Changed my mind.' }]);
    const name = editor().draft.name;
    expect(name).toBe('New agent');
    await copilot().send('Rename it, then back');
    expect(copilot().proposal).toBeNull();
  });

  it('simulated calls run against the proposal', async () => {
    buildExampleFlow();
    const before = editor().draft;
    const bodies: { agent: { name: string } }[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string));
      return new Response(JSON.stringify({ type: 'end', reason: 'caller_hung_up' }) + '\n');
    });
    scripted([
      { calls: [rename('Proposed name')] },
      { calls: [call('simulate_calls', { calls: [{ name: 'x', scenario: 'You call.', expected: 'y' }] })] },
      { text: 'Tested.' },
    ]);
    await copilot().send('Rename it and test it');
    vi.unstubAllGlobals();

    expect(bodies.map((b) => b.agent.name)).toEqual(['Proposed name']);
    expect(editor().draft).toBe(before);
  });
});

