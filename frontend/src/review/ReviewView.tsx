import { Background, Controls, ReactFlow, ReactFlowProvider, useReactFlow, type NodeTypes } from '@xyflow/react';
import { useEffect, useMemo } from 'react';
import { useCopilot, type Proposal } from '../copilot/copilot';
import { diffAgents, type AgentDiff } from '../model/diff';
import type { AgentDraft } from '../model/types';
import { erroredIds, validate } from '../model/validate';
import { AgentNodeCard } from '../graph/AgentNodeCard';
import { EdgePill } from '../graph/EdgePill';
import { toFlow, type FlowNode } from '../graph/toFlow';

// Reviewing the copilot's proposed changes: the agent as it is on the left, as it would be
// on the right, with what changed marked on each (removed and changed on the left, added
// and changed on the right; hover one to see what changed). Nothing changes until the user
// accepts. While the copilot is still working, the right-hand side follows its edits.

const nodeTypes: NodeTypes = { agentNode: AgentNodeCard, edgePill: EdgePill } as NodeTypes;
const FIT_OPTIONS = { padding: { top: 40, bottom: 32, x: 32 }, maxZoom: 1, duration: 200 };

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function ReviewView({ proposal }: { proposal: Proposal }) {
  const streaming = useCopilot((s) => s.status === 'streaming');
  const reviewError = useCopilot((s) => s.reviewError);
  const accept = useCopilot((s) => s.accept);
  const reject = useCopilot((s) => s.reject);
  const diff = useMemo(() => diffAgents(proposal.before, proposal.after), [proposal]);
  const errors = useMemo(() => validate(proposal.after).filter((i) => i.severity === 'error').length, [proposal.after]);

  return (
    <section className="review" aria-label="Review the copilot's changes">
      <header className="review__bar">
        <div className="review__summary">
          <strong>
            {streaming ? 'The copilot is proposing changes…' : `The copilot proposes ${plural(diff.changes.length, 'change')}`}
          </strong>
          <ul aria-label="Proposed changes">
            {diff.changes.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </div>
        <div className="review__actions">
          {errors > 0 && !streaming && (
            <span className="review__warn">⚠ The proposed agent has {plural(errors, 'error')}</span>
          )}
          <button type="button" className="btn" disabled={streaming} onClick={reject}>
            Reject
          </button>
          <button type="button" className="btn btn--primary" disabled={streaming} onClick={accept}>
            Accept changes
          </button>
        </div>
      </header>
      {reviewError && (
        <p className="review__error" role="alert">
          {reviewError}
        </p>
      )}
      <div className="review__panes">
        <ReviewPane title="Current" draft={proposal.before} marks={diff.before} />
        <ReviewPane title="Proposed" draft={proposal.after} marks={diff.after} />
      </div>
    </section>
  );
}

function ReviewPane(props: { title: string; draft: AgentDraft; marks: AgentDiff['before'] }) {
  return (
    <div className="review__pane" role="group" aria-label={props.title}>
      <h2 className="review__title">{props.title}</h2>
      <ReactFlowProvider>
        <ReadOnlyGraph {...props} />
      </ReactFlowProvider>
    </div>
  );
}

function ReadOnlyGraph({ draft, marks }: { draft: AgentDraft; marks: AgentDiff['before'] }) {
  const errored = useMemo(() => erroredIds(validate(draft)), [draft]);
  const nodes = useMemo<FlowNode[]>(() => {
    const { nodes } = toFlow(draft, null, errored);
    return nodes.map((n) => {
      const mark = marks.get(n.id);
      return { ...n, draggable: false, data: { ...n.data, readOnly: true, diff: mark?.change, diffNote: mark?.note } } as FlowNode;
    });
  }, [draft, errored, marks]);
  const edges = useMemo(() => toFlow(draft, null, errored).edges, [draft, errored]);

  // Keep the whole graph in view as the proposal grows.
  const { fitView } = useReactFlow();
  const count = nodes.length;
  useEffect(() => {
    const frame = requestAnimationFrame(() => void fitView(FIT_OPTIONS));
    return () => cancelAnimationFrame(frame);
  }, [count, fitView]);

  return (
    <ReactFlow<FlowNode>
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      nodesDraggable={false}
      nodesConnectable={false}
      elementsSelectable={false}
      edgesFocusable={false}
      deleteKeyCode={null}
      fitView
      fitViewOptions={FIT_OPTIONS}
      minZoom={0.1}
      maxZoom={2}
      defaultEdgeOptions={{ type: 'smoothstep', style: { strokeWidth: 1.5 } }}
      proOptions={{ hideAttribution: true }}
    >
      <Background gap={20} size={1} />
      <Controls showInteractive={false} fitViewOptions={FIT_OPTIONS} />
    </ReactFlow>
  );
}
