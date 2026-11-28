import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import App from '../App';
import type { ToolCall } from '../copilot/chatApi';
import { setChatStream, useCopilot } from '../copilot/copilot';
import { useEditor } from '../model/store';

/** A backend that plays the given steps in order. */
function scripted(steps: { text?: string; calls?: ToolCall[] }[]) {
  let i = 0;
  setChatStream(async (_request, onDelta) => {
    const step = steps[i++] ?? { text: 'Done.' };
    if (step.text) onDelta(step.text);
    return step.calls;
  });
}

const call = (name: string, args: object, id = name): ToolCall => ({ id, name, arguments: JSON.stringify(args) });
const addBye = call('add_node', { name: 'bye', task_message: 'Say goodbye.', end: true });
const linkBye = call('add_edge', { from: 'Greeting', function: 'done', description: 'The caller is done.', to: 'bye' });

const review = () => screen.queryByRole('region', { name: "Review the copilot's changes" });
const pane = (name: 'Current' | 'Proposed') => within(review()!).getByRole('group', { name });
const ask = (text: string) => act(() => useCopilot.getState().send(text));

describe('reviewing the copilot changes on the canvas', () => {
  it('splits the editor into before and after, marks what changed, and Accept applies it', async () => {
    const user = userEvent.setup();
    scripted([{ calls: [addBye, linkBye] }, { text: 'Added a goodbye. Ready for review.' }]);
    render(<App />);
    expect(review()).toBeNull();

    await ask('Add a goodbye');

    // The editor is replaced by the two versions side by side.
    expect(review()).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Speak to agent' })).toBeNull();
    expect(within(review()!).getByRole('list', { name: 'Proposed changes' })).toHaveTextContent(
      'Added node "bye".Added edge "done" from "Greeting" to "bye".',
    );
    expect(within(pane('Current')).queryByText('bye')).toBeNull();
    const bye = within(pane('Proposed')).getByText('bye').closest('.agent-node')!;
    expect(bye).toHaveClass('diff-added');
    expect(bye).toHaveAttribute('title', 'New step');
    expect(within(pane('Proposed')).getByText('done').closest('.edge-pill')).toHaveClass('diff-added');
    expect(within(pane('Proposed')).queryByRole('button', { name: 'Add an edge' })).toBeNull(); // read-only
    expect(screen.getByRole('region', { name: 'Copilot' })).toHaveTextContent('Changes ready for review');
    expect(useEditor.getState().draft.edges).toEqual({}); // not applied yet

    await user.click(within(review()!).getByRole('button', { name: 'Accept changes' }));
    expect(review()).toBeNull();
    expect(screen.getByRole('button', { name: 'Speak to agent' })).toBeInTheDocument(); // back to the editor
    expect(Object.values(useEditor.getState().draft.nodes).map((n) => n.name)).toEqual(['Greeting', 'bye']);
    expect(screen.getByText('✓ You accepted these changes.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo these changes' })).toBeInTheDocument();
  });

  it('marks what goes on the current side; Reject leaves the agent as it was', async () => {
    const user = userEvent.setup();
    scripted([{ calls: [addBye, linkBye] }, { text: 'Done.' }]);
    render(<App />);
    useCopilot.setState({ autoAccept: true });
    await ask('Add a goodbye');
    useCopilot.setState({ autoAccept: false });

    scripted([{ calls: [call('delete_edge', { from: 'Greeting', function: 'done' })] }, { text: 'Removed it.' }]);
    await ask('Remove the goodbye');
    expect(within(pane('Current')).getByText('bye').closest('.agent-node')).toHaveClass('diff-removed');
    expect(within(pane('Proposed')).queryByText('bye')).toBeNull();

    await user.click(within(review()!).getByRole('button', { name: 'Reject' }));
    expect(review()).toBeNull();
    expect(Object.values(useEditor.getState().draft.nodes).map((n) => n.name)).toEqual(['Greeting', 'bye']);
    expect(screen.getByText('✗ You rejected these changes.')).toBeInTheDocument();
  });

  it('with Auto-accept on, changes apply straight away with no review', async () => {
    const user = userEvent.setup();
    scripted([{ calls: [addBye] }, { text: 'Added.' }]);
    render(<App />);
    const toggle = screen.getByRole('checkbox', { name: 'Auto-accept changes' });
    expect(toggle).not.toBeChecked(); // reviewing is the default

    await user.click(toggle);
    await ask('Add a goodbye node');
    expect(review()).toBeNull();
    expect(Object.values(useEditor.getState().draft.nodes).map((n) => n.name)).toEqual(['Greeting', 'bye']);
    expect(JSON.parse(localStorage.getItem('agent-composer:copilot')!).state.autoAccept).toBe(true); // remembered
  });
});
