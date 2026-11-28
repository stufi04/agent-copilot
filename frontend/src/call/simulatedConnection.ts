import { BACKEND_URL } from '../backend';
import type { CallConnection, CallEvents, EndReason } from './call';

// A simulated call: the backend runs the agent against an LLM playing the caller, in text
// (backend/simulator/), and streams the conversation back as NDJSON, one event per line:
//   {"type": "node", "node": "..."}                 the conversation entered a node
//   {"type": "edge", "function": "...", "target": "...", "args": {...}}   an edge was taken
//   {"type": "agent", "text": "..."}                the agent's turn
//   {"type": "caller", "text": "..."}               the simulated caller's turn
//   {"type": "end", "reason": "agent_ended" | "caller_hung_up" | "max_turns"}
//   {"type": "error", "message": "..."}
// In the call panel these drive the same events as a voice call; the copilot's
// simulate_calls tool reads them too (copilot/simulations.ts).

export const SIMULATE_URL = `${BACKEND_URL}/api/simulate`;

export type SimulationEvent =
  | { type: 'node'; node: string }
  | { type: 'edge'; function: string; target: string; args: Record<string, unknown> }
  | { type: 'agent' | 'caller'; text: string }
  | { type: 'end'; reason: EndReason }
  | { type: 'error'; message: string };

/** Start a simulated call; resolves with the stream once the backend has accepted it. */
export async function openSimulation(agent: unknown, scenario: string, signal: AbortSignal) {
  const response = await fetch(SIMULATE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent, scenario }),
    signal,
  });
  if (!response.ok || !response.body) throw new Error(await errorText(response));
  return response.body;
}

/**
 * Read a simulated call's events as they arrive, until it ends or reports an error.
 * Rejects if the stream breaks off (or is aborted) before either.
 */
export async function readSimulation(body: NonNullable<Response['body']>, onEvent: (e: SimulationEvent) => void) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffered += value;
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? ''; // an incomplete last line waits for the next chunk
    for (const line of lines) {
      if (!line.trim()) continue;
      const event = JSON.parse(line) as SimulationEvent;
      onEvent(event);
      if (event.type === 'end' || event.type === 'error') return;
    }
  }
  throw new Error('The simulated call was cut off. Try again.');
}

export function simulatedConnection(events: CallEvents, scenario: string): CallConnection {
  const abort = new AbortController();

  async function follow(body: NonNullable<Response['body']>) {
    try {
      await readSimulation(body, (event) => {
        if (event.type === 'node') events.node(event.node);
        else if (event.type === 'agent') events.botSpeech(event.text);
        else if (event.type === 'caller') events.userSpeech(event.text, true);
        else if (event.type === 'end') events.disconnected(event.reason);
        else if (event.type === 'error') events.failed(event.message);
      });
    } catch (e) {
      if (abort.signal.aborted) return; // stopped by the user: hangUp already updated the call
      events.failed(e instanceof Error ? e.message : String(e));
    }
  }

  return {
    connect: async (agent) => {
      const body = await openSimulation(agent, scenario, abort.signal);
      void follow(body); // the call is on; the conversation arrives as it happens
    },
    disconnect: async () => abort.abort(),
  };
}

async function errorText(response: Response): Promise<string> {
  try {
    const { detail } = (await response.json()) as { detail?: unknown };
    if (typeof detail === 'string') return detail;
  } catch {
    // not JSON; fall through
  }
  return `The simulated call couldn't start (HTTP ${response.status}).`;
}
