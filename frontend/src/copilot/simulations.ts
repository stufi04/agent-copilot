import type { EndReason } from '../call/call';
import { openSimulation, readSimulation } from '../call/simulatedConnection';
import { addBotSpeech, addUserSpeech, formatTranscript, type Line } from '../call/transcript';

// The copilot's simulate_calls tool: run a batch of simulated calls against the agent on
// screen, a few at a time, through the same backend endpoint as "Simulate call" in the
// call panel. The model gets each call's transcript, the path it took (edges and what they
// collected) and how it ended, to find where the agent falls short. The chat lists the
// calls, and each can be opened in the call panel to read or run again.

export const SIMULATE_TOOL = 'simulate_calls';
export const MAX_CALLS = 8;
/** Calls running at once: enough to be quick, few enough not to trip rate limits. */
export const CONCURRENCY = 4;
/** Room for transcripts in the result the model is sent (the backend takes 50k characters). */
const TRANSCRIPT_BUDGET = 36_000;

export interface SimulationSpec {
  name: string;
  scenario: string;
  expected: string;
  expectedEnd?: string;
}

export interface EdgeTaken {
  from: string;
  function: string;
  to: string;
  args: Record<string, unknown>;
}

export interface SimulationResult extends SimulationSpec {
  lines: Line[];
  /** The nodes the call went through, in order. */
  path: string[];
  edges: EdgeTaken[];
  /** How it ended; null if it failed or was stopped. */
  end: EndReason | null;
  error?: string;
  /** Whether it ended at expectedEnd; null when there was none, or the agent didn't end it. */
  metExpectedEnd: boolean | null;
}

/** The tool's arguments as specs, or why they can't be run. */
export function parseSpecs(args: unknown): SimulationSpec[] | string {
  const calls = (args as { calls?: unknown })?.calls;
  if (!Array.isArray(calls) || !calls.length) return 'Give at least one call in "calls".';
  if (calls.length > MAX_CALLS) return `At most ${MAX_CALLS} calls at a time; split them into batches.`;
  const specs: SimulationSpec[] = [];
  for (const [i, c] of calls.entries()) {
    const { name, scenario, expected, expected_end } = (c ?? {}) as Record<string, unknown>;
    if (typeof scenario !== 'string' || !scenario.trim()) return `Call ${i + 1} needs a "scenario".`;
    specs.push({
      name: typeof name === 'string' && name.trim() ? name.trim() : `Call ${i + 1}`,
      scenario: scenario.trim(),
      expected: typeof expected === 'string' ? expected.trim() : '',
      ...(typeof expected_end === 'string' && expected_end.trim() ? { expectedEnd: expected_end.trim() } : {}),
    });
  }
  return specs;
}

/** Run one simulated call to the end, collecting what happened. Never rejects. */
export async function runSimulation(agent: unknown, spec: SimulationSpec, signal: AbortSignal): Promise<SimulationResult> {
  const result: SimulationResult = { ...spec, lines: [], path: [], edges: [], end: null, metExpectedEnd: null };
  try {
    const body = await openSimulation(agent, spec.scenario, signal);
    await readSimulation(body, (e) => {
      if (e.type === 'node') result.path.push(e.node);
      else if (e.type === 'edge')
        result.edges.push({ from: result.path.at(-1) ?? '', function: e.function, to: e.target, args: e.args ?? {} });
      else if (e.type === 'agent') result.lines = addBotSpeech(result.lines, e.text);
      else if (e.type === 'caller') result.lines = addUserSpeech(result.lines, e.text, true);
      else if (e.type === 'end') result.end = e.reason;
      else if (e.type === 'error') result.error = e.message;
    });
  } catch (e) {
    result.error = signal.aborted ? 'Stopped.' : e instanceof Error ? e.message : String(e);
  }
  if (spec.expectedEnd && result.end === 'agent_ended') result.metExpectedEnd = result.path.at(-1) === spec.expectedEnd;
  return result;
}

/** Run the calls, `CONCURRENCY` at a time, reporting each as it finishes. Results keep the specs' order. */
export async function runSimulations(
  agent: unknown,
  specs: SimulationSpec[],
  signal: AbortSignal,
  onDone: (finished: number, total: number) => void = () => {},
  run: typeof runSimulation = runSimulation,
): Promise<SimulationResult[]> {
  const results: SimulationResult[] = new Array(specs.length);
  let next = 0;
  let finished = 0;
  const worker = async () => {
    while (next < specs.length) {
      const i = next++;
      results[i] = await run(agent, specs[i], signal);
      onDone(++finished, specs.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, specs.length) }, worker));
  return results;
}

const OUTCOME: Record<EndReason, string> = {
  agent_ended: 'the agent ended the call',
  caller_hung_up: 'the caller hung up',
  max_turns: 'stopped: it went on too long without ending',
};

/** How one call went, in a few words (for the chat). */
export function outcome(r: SimulationResult): string {
  if (r.error) return r.error;
  if (!r.end) return 'did not finish';
  if (r.end === 'agent_ended') {
    const at = r.path.at(-1);
    if (r.metExpectedEnd === false) return `ended at ${at}, expected ${r.expectedEnd}`;
    return `ended at ${at}`;
  }
  return OUTCOME[r.end];
}

/** One line for the chat: how many calls ran, and how many missed their expected end. */
export function summarize(results: SimulationResult[]): string {
  const failed = results.filter((r) => r.error).length;
  const missed = results.filter((r) => r.metExpectedEnd === false).length;
  const parts = [`Simulated ${results.length} call${results.length === 1 ? '' : 's'}`];
  if (missed) parts.push(`${missed} ended somewhere other than expected`);
  if (failed) parts.push(`${failed} failed`);
  return parts.join('; ') + '.';
}

/** What the model is told: each call's outcome, path and transcript, as JSON. */
export function describeResults(results: SimulationResult[]): string {
  const perCall = Math.floor(TRANSCRIPT_BUDGET / Math.max(1, results.length));
  return JSON.stringify({
    ok: true,
    result: summarize(results),
    calls: results.map((r) => {
      const transcript = formatTranscript(r.lines);
      return {
        name: r.name,
        expected: r.expected,
        ...(r.expectedEnd ? { expected_end: r.expectedEnd, met_expected_end: r.metExpectedEnd } : {}),
        outcome: r.error ? `error: ${r.error}` : r.end ? OUTCOME[r.end] : 'did not finish',
        end_node: r.end === 'agent_ended' ? r.path.at(-1) : null,
        path: r.path,
        edges_taken: r.edges.map((e) => ({ from: e.from, edge: e.function, to: e.to, collected: e.args })),
        transcript: transcript.length > perCall ? `${transcript.slice(0, perCall)}\n[… transcript cut short]` : transcript,
      };
    }),
  });
}
