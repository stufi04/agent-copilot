import { afterEach, describe, expect, it, vi } from 'vitest';
import { SIMULATE_URL } from '../call/simulatedConnection';
import {
  CONCURRENCY,
  describeResults,
  MAX_CALLS,
  outcome,
  parseSpecs,
  runSimulation,
  runSimulations,
  summarize,
  type SimulationResult,
  type SimulationSpec,
} from './simulations';

/** A streamed NDJSON response from the simulate endpoint. */
const ndjson = (events: object[]) => new Response(events.map((e) => JSON.stringify(e) + '\n').join(''));

const spec: SimulationSpec = {
  name: 'Cancels, then keeps it',
  scenario: 'You want to cancel, then change your mind.',
  expected: 'Keeps the appointment.',
  expectedEnd: 'appointment_kept',
};

const CALL = [
  { type: 'node', node: 'greeting' },
  { type: 'agent', text: 'Book, reschedule or cancel?' },
  { type: 'caller', text: 'Cancel, please.' },
  { type: 'edge', function: 'cancel_appointment', target: 'confirm_cancellation', args: { date: 'Monday' } },
  { type: 'node', node: 'confirm_cancellation' },
  { type: 'agent', text: 'Cancel Monday?' },
  { type: 'caller', text: 'No, keep it.' },
  { type: 'edge', function: 'keep_appointment', target: 'appointment_kept', args: {} },
  { type: 'node', node: 'appointment_kept' },
  { type: 'agent', text: "It's kept. Goodbye!" },
  { type: 'end', reason: 'agent_ended' },
];

const result = (over: Partial<SimulationResult>): SimulationResult => ({
  ...spec,
  lines: [],
  path: [],
  edges: [],
  end: 'agent_ended',
  metExpectedEnd: null,
  ...over,
});

describe('parseSpecs', () => {
  it('reads the calls, naming any without a name', () => {
    expect(parseSpecs({ calls: [{ scenario: ' You call. ', expected: 'Books.', expected_end: 'confirm' }] })).toEqual([
      { name: 'Call 1', scenario: 'You call.', expected: 'Books.', expectedEnd: 'confirm' },
    ]);
  });

  it('says what is wrong with the arguments', () => {
    expect(parseSpecs({})).toMatch(/at least one call/);
    expect(parseSpecs({ calls: [{ name: 'x', expected: 'y' }] })).toMatch(/Call 1 needs a "scenario"/);
    expect(parseSpecs({ calls: Array.from({ length: MAX_CALLS + 1 }, () => ({ scenario: 's' })) })).toMatch(/At most 8/);
  });
});

describe('runSimulation', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('collects the transcript, the path, the edges with what they collected, and checks the expected end', async () => {
    const fetch = vi.fn(async () => ndjson(CALL));
    vi.stubGlobal('fetch', fetch);
    const r = await runSimulation({ name: 'Clinic' }, spec, new AbortController().signal);

    expect(fetch.mock.calls[0]).toMatchObject([SIMULATE_URL, { body: JSON.stringify({ agent: { name: 'Clinic' }, scenario: spec.scenario }) }]);
    expect(r.path).toEqual(['greeting', 'confirm_cancellation', 'appointment_kept']);
    expect(r.edges).toEqual([
      { from: 'greeting', function: 'cancel_appointment', to: 'confirm_cancellation', args: { date: 'Monday' } },
      { from: 'confirm_cancellation', function: 'keep_appointment', to: 'appointment_kept', args: {} },
    ]);
    expect(r.lines.map((l) => [l.role, l.text])).toEqual([
      ['bot', 'Book, reschedule or cancel?'],
      ['user', 'Cancel, please.'],
      ['bot', 'Cancel Monday?'],
      ['user', 'No, keep it.'],
      ['bot', "It's kept. Goodbye!"],
    ]);
    expect(r).toMatchObject({ end: 'agent_ended', metExpectedEnd: true });
    expect(r.error).toBeUndefined();
  });

  it('a call that ends at another node misses; one the agent did not end is not judged', async () => {
    vi.stubGlobal('fetch', async () => ndjson([...CALL.slice(0, 5), { type: 'end', reason: 'agent_ended' }]));
    expect(await runSimulation({}, spec, new AbortController().signal)).toMatchObject({ metExpectedEnd: false });

    vi.stubGlobal('fetch', async () => ndjson([...CALL.slice(0, 3), { type: 'end', reason: 'caller_hung_up' }]));
    expect(await runSimulation({}, spec, new AbortController().signal)).toMatchObject({ end: 'caller_hung_up', metExpectedEnd: null });
  });

  it('keeps what happened before an error, and never rejects', async () => {
    vi.stubGlobal('fetch', async () => ndjson([...CALL.slice(0, 2), { type: 'error', message: 'OpenAI is down' }]));
    const r = await runSimulation({}, spec, new AbortController().signal);
    expect(r).toMatchObject({ error: 'OpenAI is down', end: null, metExpectedEnd: null, path: ['greeting'] });

    vi.stubGlobal('fetch', async () => Response.json({ detail: "This agent can't run: no nodes" }, { status: 422 }));
    expect(await runSimulation({}, spec, new AbortController().signal)).toMatchObject({ error: "This agent can't run: no nodes" });
  });
});

describe('runSimulations', () => {
  it(`runs at most ${CONCURRENCY} at once, reports each as it finishes, and keeps the order`, async () => {
    let running = 0;
    let most = 0;
    const run = async (_agent: unknown, s: SimulationSpec) => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, s.name === 'slow' ? 20 : 1));
      running--;
      return result({ name: s.name });
    };
    const specs = ['slow', 'b', 'c', 'd', 'e', 'f'].map((name) => ({ ...spec, name }));
    const done: number[] = [];
    const results = await runSimulations({}, specs, new AbortController().signal, (n) => done.push(n), run);

    expect(results.map((r) => r.name)).toEqual(['slow', 'b', 'c', 'd', 'e', 'f']);
    expect(most).toBe(CONCURRENCY);
    expect(done).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

describe('reporting', () => {
  it('says how each call went, and sums up the batch', () => {
    expect(outcome(result({ path: ['greeting', 'appointment_kept'], metExpectedEnd: true }))).toBe('ended at appointment_kept');
    expect(outcome(result({ path: ['greeting', 'arrange_callback'], metExpectedEnd: false }))).toBe(
      'ended at arrange_callback, expected appointment_kept',
    );
    expect(outcome(result({ end: 'max_turns' }))).toMatch(/too long/);
    expect(outcome(result({ end: null, error: 'Stopped.' }))).toBe('Stopped.');

    expect(summarize([result({ metExpectedEnd: true }), result({ metExpectedEnd: false }), result({ end: null, error: 'x' })])).toBe(
      'Simulated 3 calls; 1 ended somewhere other than expected; 1 failed.',
    );
  });

  it('tells the model the outcome, path, edges and transcript of each call, within budget', () => {
    const long = 'word '.repeat(20_000);
    const sent = JSON.parse(
      describeResults([
        result({
          path: ['greeting', 'appointment_kept'],
          edges: [{ from: 'greeting', function: 'keep_appointment', to: 'appointment_kept', args: { reason: 'changed mind' } }],
          lines: [{ role: 'bot', text: 'Hi.' }, { role: 'user', text: long }],
          metExpectedEnd: true,
        }),
      ]),
    );
    expect(sent).toMatchObject({
      ok: true,
      calls: [
        {
          name: spec.name,
          expected: spec.expected,
          expected_end: 'appointment_kept',
          met_expected_end: true,
          outcome: 'the agent ended the call',
          end_node: 'appointment_kept',
          path: ['greeting', 'appointment_kept'],
          edges_taken: [{ from: 'greeting', edge: 'keep_appointment', to: 'appointment_kept', collected: { reason: 'changed mind' } }],
        },
      ],
    });
    expect(sent.calls[0].transcript).toMatch(/^Agent: Hi\.\nCaller: word/);
    expect(sent.calls[0].transcript).toMatch(/cut short\]$/);
    expect(JSON.stringify(sent).length).toBeLessThan(50_000); // what the backend accepts for a tool result
  });
});
