import { create } from 'zustand';
import { BACKEND_URL } from '../backend';
import { addBotSpeech, addUserSpeech, type Line } from './transcript';

// A call with the agent on screen, run by the backend: a voice call (backend/bot.py), or a
// simulated one, where an LLM plays the caller from a scenario (backend/simulator/).
// The store holds what the UI shows; the actual connection is a CallConnection: the Pipecat
// browser client (pipecatConnection.ts) or the simulation stream (simulatedConnection.ts)
// in the app, and a fake in tests.


export type CallStatus = 'idle' | 'connecting' | 'connected' | 'ended' | 'error';

/** How a call ended, when the backend says (simulated calls do). */
export type EndReason = 'agent_ended' | 'caller_hung_up' | 'max_turns';

/** What kind of call to make: a scenario makes it a simulated one. */
export interface CallOptions {
  scenario?: string;
}

/** What a connection reports back while a call runs. */
export interface CallEvents {
  userSpeech(text: string, final: boolean): void;
  botSpeech(text: string): void;
  /** The conversation entered this node (by name). */
  node(name: string): void;
  disconnected(reason?: EndReason): void;
  /** The call broke off with an error (the transcript so far stays). */
  failed(message: string): void;
}

export interface CallConnection {
  /** Resolves once the agent is ready to talk. */
  connect(agent: unknown): Promise<void>;
  disconnect(): Promise<void>;
}

export type ConnectionFactory = (events: CallEvents, options: CallOptions) => CallConnection;

interface CallState {
  status: CallStatus;
  lines: Line[];
  /** Name of the node the conversation is in, while connected. */
  activeNode: string | null;
  error: string | null;
  /** The name of the agent being called, as it was when the call started. */
  agentName: string | null;
  /** The simulated caller's scenario; null for a voice call. */
  scenario: string | null;
  endReason: EndReason | null;
  /** When the current call started (ms since the epoch); names its transcript file. */
  startedAt: number | null;

  /** Start a call: a voice call, or with a scenario, a simulated one. */
  start(agent: { name: string }, options?: CallOptions): Promise<void>;
  hangUp(): Promise<void>;
  /** Close the call panel once a call is over. */
  dismiss(): void;
  /** Show a simulated call that already ran (e.g. one the copilot ran) in the panel. */
  show(call: { agentName: string; scenario: string; lines: Line[]; endReason: EndReason | null; error?: string }): void;
}

let factory: ConnectionFactory | null = null;
let connection: CallConnection | null = null;

/** Use another connection (tests), or restore the default with null. */
export function setConnectionFactory(f: ConnectionFactory | null) {
  factory = f;
}

async function defaultFactory(options: CallOptions): Promise<ConnectionFactory> {
  if (options.scenario !== undefined) {
    const { simulatedConnection } = await import('./simulatedConnection');
    return (events) => simulatedConnection(events, options.scenario!);
  }
  // Loaded on demand: the Pipecat client is only needed once someone starts a call.
  const { pipecatConnection } = await import('./pipecatConnection');
  return pipecatConnection;
}

const idle = { status: 'idle' as const, lines: [], activeNode: null, error: null, agentName: null, scenario: null, endReason: null, startedAt: null };

export const useCall = create<CallState>()((set, get) => ({
  ...idle,

  start: async (agent, options = {}) => {
    if (get().status === 'connecting' || get().status === 'connected') return;
    const scenario = options.scenario?.trim() || null;
    set({ ...idle, status: 'connecting', agentName: agent.name, scenario, startedAt: Date.now() });
    const live = (s: CallState) => s.status === 'connected' || s.status === 'connecting';

    const events: CallEvents = {
      userSpeech: (text, final) => set((s) => ({ lines: addUserSpeech(s.lines, text, final) })),
      botSpeech: (text) => set((s) => ({ lines: addBotSpeech(s.lines, text) })),
      node: (name) => set({ activeNode: name }),
      disconnected: (reason) => {
        connection = null;
        set((s) => (live(s) ? { status: 'ended', activeNode: null, endReason: reason ?? null } : {}));
      },
      failed: (message) => {
        connection = null;
        set((s) => (live(s) ? { status: 'error', activeNode: null, error: message } : {}));
      },
    };

    try {
      const opts: CallOptions = scenario === null ? {} : { scenario };
      const make = factory ?? (await defaultFactory(opts));
      const conn = make(events, opts);
      connection = conn;
      await conn.connect(agent);
      if (connection === conn) set((s) => (s.status === 'connecting' ? { status: 'connected' } : {}));
    } catch (e) {
      connection = null;
      set({ status: 'error', activeNode: null, error: describeError(e) });
    }
  },

  hangUp: async () => {
    const conn = connection;
    connection = null;
    set((s) => ({ status: s.status === 'idle' ? 'idle' : 'ended', activeNode: null }));
    await conn?.disconnect();
  },

  dismiss: () => {
    if (get().status === 'connecting' || get().status === 'connected') return;
    set(idle);
  },

  show: (call) => {
    if (get().status === 'connecting' || get().status === 'connected') return;
    set({
      ...idle,
      status: call.error ? 'error' : 'ended',
      agentName: call.agentName,
      scenario: call.scenario,
      lines: call.lines,
      endReason: call.endReason,
      error: call.error ?? null,
      startedAt: Date.now(),
    });
  },
}));

function describeError(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof DOMException && (e.name === 'NotAllowedError' || e.name === 'SecurityError'))
    return 'Microphone access was blocked. Allow the microphone for this page and try again.';
  if (/fetch|network|Failed to|ECONNREFUSED|NetworkError|status/i.test(message))
    return `Couldn't reach the backend at ${BACKEND_URL}. Start it with "make run" and try again.`;
  return message || 'The call could not be started.';
}
