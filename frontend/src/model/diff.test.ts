import { describe, expect, it } from 'vitest';
import branching from '../../../backend/branching_flow.json';
import { applyTool } from './copilotOps';
import { diffAgents, sameAgent } from './diff';
import { exportAgent } from './export';
import { importAgentData } from './import';
import type { AgentDraft } from './types';

function clinic(): AgentDraft {
  const r = importAgentData(branching);
  if (!r.ok) throw new Error(r.errors.join());
  return r.draft;
}

/** Apply copilot tools in turn, as a reply would. */
function edit(d: AgentDraft, ...steps: [string, object][]): AgentDraft {
  for (const [tool, args] of steps) {
    const { draft, result } = applyTool(d, tool, args);
    if (!result.ok) throw new Error(`${tool}: ${result.error}`);
    d = draft;
  }
  return d;
}

const idOf = (d: AgentDraft, name: string) => Object.values(d.nodes).find((n) => n.name === name)!.id;
const edgeId = (d: AgentDraft, from: string, fn: string) =>
  Object.values(d.edges).find((e) => e.sourceId === idOf(d, from) && e.function === fn)!.id;

describe('diffAgents', () => {
  it('finds nothing between identical agents', () => {
    const d = clinic();
    expect(diffAgents(d, d)).toEqual({ before: new Map(), after: new Map(), changes: [] });
  });

  it('marks added nodes and edges on the proposed side only', () => {
    const before = clinic();
    const after = edit(
      before,
      ['add_node', { name: 'opening_hours', task_message: 'Give the opening hours, then say goodbye.', end: true }],
      ['add_edge', { from: 'greeting', function: 'ask_hours', description: 'The caller asks when the clinic is open.', to: 'opening_hours' }],
    );
    const diff = diffAgents(before, after);
    expect(diff.changes).toEqual(['Added node "opening_hours".', 'Added edge "ask_hours" from "greeting" to "opening_hours".']);
    expect(diff.after.get(idOf(after, 'opening_hours'))).toEqual({ change: 'added', note: 'New step' });
    expect(diff.after.get(edgeId(after, 'greeting', 'ask_hours'))?.change).toBe('added');
    expect(diff.before.size).toBe(0);
  });

  it('marks removed ones on the current side only', () => {
    const before = clinic();
    const after = edit(before, ['delete_edge', { from: 'offer_times', function: 'no_time_works' }]);
    const diff = diffAgents(before, after);
    expect(diff.changes).toEqual(['Removed node "arrange_callback".', 'Removed edge "no_time_works" from "offer_times".']);
    expect(diff.before.get(idOf(before, 'arrange_callback'))).toEqual({ change: 'removed', note: 'Removed' });
    expect(diff.before.get(edgeId(before, 'offer_times', 'no_time_works'))?.change).toBe('removed');
    expect(diff.after.size).toBe(0);
  });

  it('says what changed in a node or edge, on both sides', () => {
    const before = clinic();
    const after = edit(
      before,
      ['update_node', { name: 'collect_details', new_name: 'collect_patient_details', task_message: 'Ask for the name and date of birth.' }],
      ['update_edge', { from: 'greeting', function: 'book_appointment', description: 'The caller wants a new appointment.' }],
    );
    const diff = diffAgents(before, after);
    expect(diff.changes).toEqual([
      'Renamed node "collect_details" to "collect_patient_details" (also: task message).',
      'Changed edge "book_appointment" from "greeting": description.',
    ]);
    expect(diff.after.get(idOf(after, 'collect_patient_details'))).toEqual({
      change: 'changed',
      note: 'Renamed from "collect_details", task message',
    });
    expect(diff.before.get(idOf(before, 'collect_details'))).toEqual({ change: 'changed', note: 'Renamed to "collect_patient_details"' });
    expect(diff.before.get(edgeId(before, 'greeting', 'book_appointment'))).toEqual({ change: 'changed', note: 'Description' });
  });

  it('matches by name when the agent was rebuilt with new ids, so only real changes show', () => {
    const before = clinic();
    const rebuilt = exportAgent(before);
    rebuilt.nodes.find((n) => n.name === 'arrange_callback')!.task_messages = [{ role: 'developer', content: 'Offer a callback tomorrow.' }];
    const after = edit(before, ['replace_agent', { agent: { ...rebuilt, persona: rebuilt.persona } }]);

    expect(Object.keys(after.nodes)).not.toContain(idOf(before, 'greeting')); // all new ids
    expect(diffAgents(before, after).changes).toEqual(['Changed node "arrange_callback": task message.']);
  });

  it('reports agent settings and the start node', () => {
    const before = clinic();
    const after = edit(before, ['update_agent', { name: 'Front Desk', persona: 'You are brisk.' }], ['set_start_node', { name: 'collect_details' }]);
    expect(diffAgents(before, after).changes).toEqual([
      'Renamed the agent to "Front Desk".',
      'Changed the persona.',
      'Changed node "greeting": no longer the start.',
      'Changed node "collect_details": now the start.',
    ]);
  });

  it('sameAgent compares content, not identity', () => {
    const d = clinic();
    expect(sameAgent(d, structuredClone(d))).toBe(true);
    expect(sameAgent(d, edit(d, ['update_agent', { name: 'Other' }]))).toBe(false);
  });
});
