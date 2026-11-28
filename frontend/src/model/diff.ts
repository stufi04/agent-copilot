import type { AgentDraft, AgentEdge, AgentNode, Id } from './types';

// What changed between two versions of an agent: for reviewing the copilot's proposed
// changes before they're applied. Elements are matched by id (the copilot's edits keep
// ids), then nodes by name and edges by their source node and function name (a rebuild
// with replace_agent makes new ids for everything).

export type Change = 'added' | 'removed' | 'changed';

export interface AgentDiff {
  /** Elements of the old version that went or changed, by id, with what happened to each. */
  before: Map<Id, { change: Change; note: string }>;
  /** Elements of the new version that are new or changed, by id. */
  after: Map<Id, { change: Change; note: string }>;
  /** Every change, as a line for the user to read. */
  changes: string[];
}

const name = (n: AgentNode | undefined) => n?.name.trim() || 'untitled';
const fieldsKey = (e: AgentEdge) =>
  JSON.stringify(e.properties.map((p) => [p.key.trim(), p.type, p.description.trim(), p.required, p.enumText.trim()]));

export function diffAgents(before: AgentDraft, after: AgentDraft): AgentDiff {
  const diff: AgentDiff = { before: new Map(), after: new Map(), changes: [] };

  // ---- agent settings ----
  if (before.name.trim() !== after.name.trim()) diff.changes.push(`Renamed the agent to "${after.name.trim()}".`);
  if (before.persona.trim() !== after.persona.trim()) diff.changes.push('Changed the persona.');
  if (before.voiceId !== after.voiceId) diff.changes.push('Changed the voice.');
  if (before.model !== after.model) diff.changes.push(`Changed the model to ${after.model}.`);

  // ---- nodes: after id -> before id ----
  const nodeMatch = new Map<Id, Id>();
  const unmatchedBefore = new Set(Object.keys(before.nodes));
  for (const id of Object.keys(after.nodes))
    if (before.nodes[id]) {
      nodeMatch.set(id, id);
      unmatchedBefore.delete(id);
    }
  for (const n of Object.values(after.nodes)) {
    if (nodeMatch.has(n.id)) continue;
    const old = [...unmatchedBefore].find((b) => name(before.nodes[b]) === name(n));
    if (old) {
      nodeMatch.set(n.id, old);
      unmatchedBefore.delete(old);
    }
  }
  const toBefore = (afterId: Id | null) => (afterId ? (nodeMatch.get(afterId) ?? null) : null);

  for (const n of Object.values(after.nodes)) {
    const oldId = nodeMatch.get(n.id);
    if (!oldId) {
      diff.after.set(n.id, { change: 'added', note: 'New step' });
      diff.changes.push(`Added node "${name(n)}".`);
      continue;
    }
    const old = before.nodes[oldId];
    const what: string[] = [];
    if (old.taskMessage.trim() !== n.taskMessage.trim()) what.push('task message');
    if (old.roleMessage.trim() !== n.roleMessage.trim()) what.push('role message');
    if (old.end !== n.end) what.push(n.end ? 'now ends the call' : 'no longer ends the call');
    if ((before.initialNodeId === oldId) !== (after.initialNodeId === n.id)) what.push(after.initialNodeId === n.id ? 'now the start' : 'no longer the start');
    const renamed = name(old) !== name(n);
    if (!renamed && !what.length) continue;
    const line = renamed
      ? `Renamed node "${name(old)}" to "${name(n)}"${what.length ? ` (also: ${what.join(', ')})` : ''}.`
      : `Changed node "${name(n)}": ${what.join(', ')}.`;
    const note = [renamed && `renamed from "${name(old)}"`, ...what].filter(Boolean).join(', ');
    diff.after.set(n.id, { change: 'changed', note: capitalise(note) });
    diff.before.set(oldId, { change: 'changed', note: renamed ? `Renamed to "${name(n)}"` : capitalise(what.join(', ')) });
    diff.changes.push(line);
  }
  for (const id of unmatchedBefore) {
    diff.before.set(id, { change: 'removed', note: 'Removed' });
    diff.changes.push(`Removed node "${name(before.nodes[id])}".`);
  }

  // ---- edges ----
  const edgeKey = (sourceId: Id | null, e: AgentEdge) => `${sourceId}\u0000${e.function.trim()}`;
  const beforeByKey = new Map(Object.values(before.edges).map((e) => [edgeKey(e.sourceId, e), e.id]));
  const unmatchedEdges = new Set(Object.keys(before.edges));
  const label = (e: AgentEdge, d: AgentDraft) => `"${e.function.trim() || 'unnamed'}" from "${name(d.nodes[e.sourceId])}"`;

  for (const e of Object.values(after.edges)) {
    let oldId: Id | undefined = before.edges[e.id] ? e.id : undefined;
    if (!oldId) {
      const candidate = beforeByKey.get(edgeKey(toBefore(e.sourceId), e));
      if (candidate && unmatchedEdges.has(candidate)) oldId = candidate;
    }
    if (!oldId || !unmatchedEdges.has(oldId)) {
      diff.after.set(e.id, { change: 'added', note: 'New edge' });
      const to = e.targetId ? ` to "${name(after.nodes[e.targetId])}"` : '';
      diff.changes.push(`Added edge ${label(e, after)}${to}.`);
      continue;
    }
    unmatchedEdges.delete(oldId);
    const old = before.edges[oldId];
    const what: string[] = [];
    if (old.function.trim() !== e.function.trim()) what.push(`renamed from "${old.function.trim()}"`);
    if (old.description.trim() !== e.description.trim()) what.push('description');
    if (toBefore(e.targetId) !== old.targetId) what.push(`now leads to "${e.targetId ? name(after.nodes[e.targetId]) : 'nothing'}"`);
    if (toBefore(e.sourceId) !== old.sourceId) what.push('moved');
    if (fieldsKey(old) !== fieldsKey(e)) what.push('fields');
    if (!what.length) continue;
    diff.after.set(e.id, { change: 'changed', note: capitalise(what.join(', ')) });
    diff.before.set(oldId, { change: 'changed', note: capitalise(what.join(', ')) });
    diff.changes.push(`Changed edge ${label(e, after)}: ${what.join(', ')}.`);
  }
  for (const id of unmatchedEdges) {
    diff.before.set(id, { change: 'removed', note: 'Removed' });
    diff.changes.push(`Removed edge ${label(before.edges[id], before)}.`);
  }
  return diff;
}

/** Whether two versions of the agent are the same (they may be different objects). */
export const sameAgent = (a: AgentDraft, b: AgentDraft) => a === b || JSON.stringify(a) === JSON.stringify(b);

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
