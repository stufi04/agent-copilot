import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { applyTool } from '../model/copilotOps';
import { exportAgent } from '../model/export';
import { describeAgent, describeIssues } from '../model/describe';
import { diffAgents, sameAgent } from '../model/diff';
import { useEditor } from '../model/store';
import type { AgentDraft } from '../model/types';
import { validate } from '../model/validate';
import { streamChat, type ChatMessage, type ChatStream, type ToolCall } from './chatApi';
import { describeResults, parseSpecs, runSimulations, SIMULATE_TOOL, summarize } from './simulations';
import type { Attachment } from './attachment';

// The copilot chat in the bottom panel. The conversation lives here (and in localStorage);
// the backend is stateless and gets the whole conversation, plus the agent on screen,
// with each request.
//
// One message from the user can take several steps: whenever the model asks for graph
// edits (tool calls), they're applied to the editor right away, their results go back to
// the model, and it's asked again, until it answers with text alone. Everything the
// copilot changes while answering one message is a single undo step.
//
// When it's done, the editor checks the agent: if the copilot's changes left errors
// that weren't there before, it's asked once to fix them; any still left are shown.
//
// By default the user reviews the copilot's changes: its edits go to a proposed copy of
// the agent (it keeps building on that over later messages), the editor shows before and
// after side by side, and nothing changes until the user accepts. With auto-accept on,
// edits apply to the agent straight away, as they're made.
//
// One tool doesn't edit: simulate_calls runs simulated calls against the agent on screen
// (simulations.ts) and reports how they went, so the copilot can test the agent in bulk.

export type CopilotStatus = 'idle' | 'streaming' | 'error';

/** Changes the copilot proposed, waiting for the user to accept or reject them. */
export interface Proposal {
  /** The agent as it was when the copilot started proposing. */
  before: AgentDraft;
  /** The agent with the proposed changes. */
  after: AgentDraft;
}

export const MIN_HEIGHT = 160;
export const DEFAULT_HEIGHT = 280;
/** Most model calls one message may take, so a confused model can't loop forever. */
export const MAX_STEPS = 10;
/**
 * What a file sent without a message asks for: build an agent from it, or check the one there
 * is against it. The copilot works out whether the file is a call or guidelines.
 */
export const BUILD_FROM_ATTACHMENT = 'Build an agent from this file.';
export const REVIEW_AGAINST_ATTACHMENT = 'Check the agent against this file: what is wrong, and how would you fix it?';
/** A new agent is one node and nothing else, so an agent with no edges has nothing to audit yet. */
const attachmentRequest = (d: AgentDraft) => (Object.keys(d.edges).length ? REVIEW_AGAINST_ATTACHMENT : BUILD_FROM_ATTACHMENT);

interface CopilotState {
  messages: ChatMessage[];
  status: CopilotStatus;
  error: string | null;
  /** Whether the panel is expanded, and its height in px when it is. */
  open: boolean;
  height: number;
  /**
   * The agent as the copilot's last reply left it, if that reply changed it. While the
   * editor still shows exactly that, one undo takes the reply's changes back.
   */
  lastChange: AgentDraft | null;
  /** Errors the copilot's last reply left in the agent (that weren't there before it). */
  leftProblems: string[];
  /** What the copilot is doing that takes a while (simulating calls), while it does. */
  progress: string | null;
  /** Apply the copilot's edits straight away (true), or propose them for review first (false). */
  autoAccept: boolean;
  proposal: Proposal | null;
  /** Why the last accept didn't go through, if it didn't. */
  reviewError: string | null;

  /** Send a message, optionally with a file (a call transcript, or guidelines) to build the agent from or check it against. */
  send(text: string, attachment?: Attachment): Promise<void>;
  /** Stop the reply being written; what has arrived (and any edits made) stays. */
  stop(): void;
  /** Start a new conversation. */
  clear(): void;
  setOpen(open: boolean): void;
  setHeight(height: number): void;
  setAutoAccept(on: boolean): void;
  /** Apply the proposed changes to the agent, as one undo step. */
  accept(): void;
  /** Drop the proposed changes. */
  reject(): void;
}

let stream: ChatStream = streamChat;
let controller: AbortController | null = null;

/** Use another stream (tests), or restore the real one with null. */
export function setChatStream(s: ChatStream | null) {
  stream = s ?? streamChat;
}

/** Drop the reply placeholder if nothing arrived in it. */
const withoutEmptyReply = (messages: ChatMessage[]) => {
  const last = messages[messages.length - 1];
  return last?.role === 'assistant' && !last.content && !last.toolCalls?.length ? messages.slice(0, -1) : messages;
};

const editor = () => useEditor.getState();
/** The agent the copilot is working on: its proposal while there is one, otherwise the editor's. */
const working = () => useCopilot.getState().proposal?.after ?? editor().draft;

/** Put the copilot's edited agent in place: in the editor, or in the proposal under review. */
function applyEdit(draft: AgentDraft, turnId: string) {
  const { autoAccept, proposal } = useCopilot.getState();
  if (autoAccept) editor().applyCopilotDraft(draft, turnId);
  else useCopilot.setState({ proposal: { before: proposal?.before ?? editor().draft, after: draft }, reviewError: null });
}

export const ACCEPTED_NOTE = "[The user accepted your proposed changes: they're now in the agent.]";
export const REJECTED_NOTE = '[The user rejected your proposed changes: the agent is as it was before them.]';

/** The agent's validation errors (not warnings), as the model is shown them. */
export const errorsIn = (d: AgentDraft) => describeIssues(d, validate(d).filter((i) => i.severity === 'error'));

/** What the editor tells the copilot when its changes left errors behind. */
export function checkMessage(problems: string[]): string {
  return [
    "[Automatic check by the editor] Your changes left the agent with these errors, which weren't there before:",
    ...problems.map((p) => `- ${p}`),
    'Fix them with your tools, then reply briefly. If one needs a decision from the user, ask them instead.',
  ].join('\n');
}

type ToolMessage = Extract<ChatMessage, { role: 'tool' }>;

/** Run simulate_calls against the agent on screen; the agent isn't changed. */
async function runSimulateCall(call: ToolCall, signal: AbortSignal, progress: (text: string) => void): Promise<ToolMessage> {
  const failed = (error: string): ToolMessage => ({
    role: 'tool',
    toolCallId: call.id,
    content: JSON.stringify({ ok: false, error }),
    ok: false,
    summary: `${SIMULATE_TOOL}: ${error}`,
  });
  let args: unknown;
  try {
    args = JSON.parse(call.arguments || '{}');
  } catch {
    return failed('The arguments were not valid JSON.');
  }
  const specs = parseSpecs(args);
  if (typeof specs === 'string') return failed(specs);
  const draft = working();
  const errors = errorsIn(draft);
  if (errors.length) return failed(`The agent has errors, so it can't run until they're fixed: ${errors.join('; ')}`);

  const total = specs.length;
  progress(`Simulating ${total} call${total === 1 ? '' : 's'}… (0 of ${total} done)`);
  const results = await runSimulations(exportAgent(draft), specs, signal, (done) =>
    progress(`Simulating ${total} call${total === 1 ? '' : 's'}… (${done} of ${total} done)`),
  );
  return { role: 'tool', toolCallId: call.id, content: describeResults(results), ok: true, summary: summarize(results), simulations: results };
}

/** Apply one tool call to the editor, returning the message that tells the model how it went. */
function runToolCall(call: ToolCall, turnId: string): Extract<ChatMessage, { role: 'tool' }> {
  let args: unknown;
  try {
    args = JSON.parse(call.arguments || '{}');
  } catch {
    args = undefined;
  }
  const before = working();
  const { draft, result } =
    args === undefined
      ? { draft: before, result: { ok: false as const, error: 'The arguments were not valid JSON.' } }
      : applyTool(before, call.name, args);
  if (draft !== before) applyEdit(draft, turnId);

  const summary = result.ok ? result.summary : `${call.name}: ${result.error}`;
  const content = JSON.stringify(
    result.ok
      ? { ok: true, result: result.summary, ...(result.hint ? { hint: result.hint } : {}), issues: describeIssues(draft) }
      : { ok: false, error: result.error },
  );
  return { role: 'tool', toolCallId: call.id, content, ok: result.ok, summary };
}

export const useCopilot = create<CopilotState>()(
  persist(
    (set, get) => ({
      messages: [],
      status: 'idle',
      error: null,
      open: true,
      height: DEFAULT_HEIGHT,
      lastChange: null,
      leftProblems: [],
      progress: null,
      autoAccept: false,
      proposal: null,
      reviewError: null,

      send: async (text, attachment) => {
        const content = text.trim() || (attachment ? attachmentRequest(working()) : '');
        if (!content || get().status === 'streaming') return;

        const mine = new AbortController();
        controller = mine;
        const current = () => controller === mine; // false once stopped by "New chat" or a newer message
        const turnId = crypto.randomUUID();
        let changed = false;
        let checked = false; // the copilot gets one nudge per message to fix what it broke
        const errorsBefore = new Set(errorsIn(working()));
        const newErrors = () => (changed ? errorsIn(working()).filter((e) => !errorsBefore.has(e)) : []);

        set((s) => ({
          messages: [...s.messages, attachment ? { role: 'user', content, attachment } : { role: 'user', content }],
          status: 'streaming',
          error: null,
          open: true,
          lastChange: null,
          leftProblems: [],
        }));

        const appendToReply = (delta: string) => {
          if (!current()) return;
          set((s) => {
            const messages = [...s.messages];
            const last = messages[messages.length - 1] as Extract<ChatMessage, { role: 'assistant' }>;
            messages[messages.length - 1] = { ...last, content: last.content + delta };
            return { messages };
          });
        };

        const finish = (update: Partial<CopilotState>) => {
          if (!current()) return;
          set((s) => ({
            ...update,
            progress: null,
            messages: withoutEmptyReply(s.messages),
            lastChange: changed && s.autoAccept ? editor().draft : null,
            leftProblems: newErrors(),
            // Edits that cancel each other out leave nothing to review.
            proposal: s.proposal && sameAgent(s.proposal.before, s.proposal.after) ? null : s.proposal,
          }));
          controller = null;
        };

        try {
          for (let step = 0; ; step++) {
            if (step === MAX_STEPS) {
              finish({ status: 'error', error: `The copilot stopped after ${MAX_STEPS} steps without finishing. Ask it to carry on, or undo its changes.` });
              return;
            }
            const history = get().messages;
            set({ messages: [...history, { role: 'assistant', content: '' }] });
            const review = !get().autoAccept;
            const calls = (await stream({ messages: history, agent: describeAgent(working()), review }, appendToReply, mine.signal)) ?? [];
            if (!current()) return;
            if (!calls.length) {
              const problems = newErrors();
              if (problems.length && !checked) {
                // Finished, but broke something: ask once for a fix before handing back.
                checked = true;
                set((s) => ({
                  messages: [...withoutEmptyReply(s.messages), { role: 'check', content: checkMessage(problems), problems }],
                }));
                continue;
              }
              finish({ status: 'idle' });
              return;
            }

            // The model asked for edits: record them on its message, apply them, report back.
            set((s) => {
              const messages = [...s.messages];
              const last = messages[messages.length - 1] as Extract<ChatMessage, { role: 'assistant' }>;
              messages[messages.length - 1] = { ...last, toolCalls: calls };
              return { messages };
            });
            const results: ToolMessage[] = [];
            for (const call of calls) {
              if (call.name === SIMULATE_TOOL) {
                const progress = (text: string) => current() && set({ progress: text });
                results.push(await runSimulateCall(call, mine.signal, progress));
                if (!current()) return;
                set({ progress: null });
              } else {
                const message = runToolCall(call, turnId);
                if (message.ok) changed = true;
                results.push(message);
              }
            }
            set((s) => ({ messages: [...s.messages, ...results] }));
            if (mine.signal.aborted) {
              finish({ status: 'idle' });
              return;
            }
          }
        } catch (e) {
          if (mine.signal.aborted) finish({ status: 'idle' });
          else finish({ status: 'error', error: e instanceof Error ? e.message : String(e) });
        }
      },

      stop: () => controller?.abort(),

      clear: () => {
        const c = controller;
        controller = null;
        c?.abort();
        set({ messages: [], status: 'idle', error: null, lastChange: null, leftProblems: [], progress: null });
      },

      setAutoAccept: (autoAccept) => set({ autoAccept }),

      accept: () => {
        const { proposal, status } = get();
        if (!proposal || status === 'streaming') return;
        if (!sameAgent(editor().draft, proposal.before)) {
          set({ reviewError: 'The agent was changed while these changes were waiting, so they no longer fit. Reject them and ask the copilot again.' });
          return;
        }
        editor().applyCopilotDraft(proposal.after, crypto.randomUUID()); // one undo step
        const summary = diffAgents(proposal.before, proposal.after).changes;
        set((s) => ({
          proposal: null,
          reviewError: null,
          lastChange: editor().draft,
          leftProblems: [],
          messages: [...s.messages, { role: 'review', accepted: true, content: `${ACCEPTED_NOTE}\n${summary.map((c) => `- ${c}`).join('\n')}` }],
        }));
      },

      reject: () => {
        if (!get().proposal || get().status === 'streaming') return;
        set((s) => ({ proposal: null, reviewError: null, leftProblems: [], messages: [...s.messages, { role: 'review', accepted: false, content: REJECTED_NOTE }] }));
      },

      setOpen: (open) => set({ open }),
      setHeight: (height) => set({ height: Math.max(MIN_HEIGHT, Math.round(height)) }),
    }),
    {
      name: 'agent-composer:copilot',
      version: 2,
      // Version 2 renamed a message's `transcript` to `attachment`, when files could be guidelines too.
      migrate: (persisted, version) => {
        const state = persisted as { messages?: Record<string, unknown>[] };
        if (version < 2 && Array.isArray(state?.messages))
          state.messages = state.messages.map(({ transcript, ...m }) => (transcript ? { ...m, attachment: transcript } : m));
        return state as never;
      },
      // A reply cut off by a reload is kept as it was; the status starts fresh. The undo
      // history doesn't survive a reload, so neither does lastChange.
      // A proposal waiting for review is kept, like the conversation that made it.
      partialize: (s) => ({
        messages: withoutEmptyReply(s.messages),
        open: s.open,
        height: s.height,
        autoAccept: s.autoAccept,
        proposal: s.proposal,
      }),
    },
  ),
);
