import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import App from '../App';
import { useEditor } from '../model/store';
import { BUILD_FROM_ATTACHMENT, REVIEW_AGAINST_ATTACHMENT, setChatStream, useCopilot } from './copilot';

/** A chat stream the test drives, returning the messages each call was sent. */
function fakeStream() {
  const fake = { calls: [] as unknown[], say: (_t: string) => {}, finish: () => {} };
  setChatStream(
    ({ messages }, onDelta, signal) =>
      new Promise<void>((resolve, reject) => {
        fake.calls.push(messages);
        fake.say = (t) => act(() => onDelta(t));
        fake.finish = () => act(() => resolve());
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      }),
  );
  return fake;
}

const panel = () => screen.getByRole('region', { name: 'Copilot' });
const box = () => screen.getByRole('textbox', { name: 'Message the copilot' });

describe('CopilotPanel', () => {
  it('chats: Enter sends, the reply streams in, then the box is ready again', async () => {
    const user = userEvent.setup();
    const fake = fakeStream();
    render(<App />);

    expect(panel()).toHaveTextContent('or ask it to change it');
    await user.type(box(), 'How should I structure a booking agent?{Enter}');

    expect(fake.calls).toEqual([[{ role: 'user', content: 'How should I structure a booking agent?' }]]);
    expect(box()).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
    expect(panel()).toHaveTextContent('Writing…');

    fake.say('Start with a greeting node');
    fake.say(' that branches on intent.');
    await fake.finish();

    expect(panel()).toHaveTextContent('Start with a greeting node that branches on intent.');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled(); // nothing typed yet
    expect(panel()).not.toHaveTextContent('Writing…');
  });

  it('Shift+Enter adds a new line instead of sending', async () => {
    const user = userEvent.setup();
    const fake = fakeStream();
    render(<App />);

    await user.type(box(), 'Line one{Shift>}{Enter}{/Shift}Line two');
    expect(fake.calls).toHaveLength(0);
    expect(box()).toHaveValue('Line one\nLine two');

    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(fake.calls).toEqual([[{ role: 'user', content: 'Line one\nLine two' }]]);
  });

  it('Stop ends the reply and keeps what arrived', async () => {
    const user = userEvent.setup();
    const fake = fakeStream();
    render(<App />);

    await user.type(box(), 'Hi{Enter}');
    fake.say('Partial answer');
    await user.click(screen.getByRole('button', { name: 'Stop' }));

    expect(panel()).toHaveTextContent('Partial answer');
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
  });

  it('shows errors from the backend in the chat', async () => {
    const user = userEvent.setup();
    setChatStream(() => Promise.reject(new Error("Couldn't reach the backend at http://localhost:7860.")));
    render(<App />);

    await user.type(box(), 'Hi{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't reach the backend");
  });

  it('New chat clears the conversation', async () => {
    const user = userEvent.setup();
    const fake = fakeStream();
    render(<App />);

    await user.type(box(), 'Hi{Enter}');
    fake.say('Hello!');
    await fake.finish();
    await user.click(screen.getByRole('button', { name: 'New chat' }));

    expect(panel()).not.toHaveTextContent('Hello!');
    expect(useCopilot.getState().messages).toEqual([]);
    expect(screen.getByRole('button', { name: 'New chat' })).toBeDisabled();
  });

  it('collapses to its header bar and opens again', async () => {
    const user = userEvent.setup();
    render(<App />);
    const toggle = screen.getByRole('button', { name: 'Copilot' });

    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('textbox', { name: 'Message the copilot' })).not.toBeInTheDocument();
    await user.click(toggle);
    expect(box()).toBeInTheDocument();
  });

  it('⌘Z in the message box is left to the text, not the graph', async () => {
    const user = userEvent.setup();
    render(<App />);
    act(() => useEditor.getState().updateAgent({ name: 'Renamed' }));
    expect(useEditor.getState().past.length).toBeGreaterThan(0); // there is something to undo
    const before = useEditor.getState().draft;

    await user.click(box());
    await user.keyboard('{Meta>}z{/Meta}{Control>}z{/Control}');
    expect(useEditor.getState().draft).toBe(before);
  });

  it('lists the edits under the reply, and "Undo these changes" takes them all back', async () => {
    useCopilot.setState({ autoAccept: true });
    const user = userEvent.setup();
    const before = useEditor.getState().draft;
    let step = 0;
    setChatStream(async (_request, onDelta) => {
      step++;
      if (step === 1)
        return [
          { id: 'a', name: 'add_node', arguments: '{"name": "bye", "task_message": "Say bye.", "end": true}' },
          { id: 'b', name: 'add_edge', arguments: '{"from": "Greeting", "function": "done", "description": "Done.", "to": "nowhere"}' },
        ];
      onDelta('Added a goodbye node.');
    });
    render(<App />);

    await user.type(box(), 'Add a goodbye{Enter}');
    await screen.findByRole('button', { name: 'Undo these changes' });
    expect(panel()).toHaveTextContent('✓ Added node "bye".');
    expect(panel()).toHaveTextContent(/✗ add_edge: There's no node named "nowhere"/);
    expect(screen.getAllByText('bye').length).toBeGreaterThan(0); // on the canvas
    // "bye" was left unconnected: the copilot was asked to fix it, didn't, and you're told.
    expect(panel()).toHaveTextContent('Checked the agent: these changes left 1 problem. Asking the copilot to fix it.');
    expect(within(panel()).getByRole('status')).toHaveTextContent(
      '⚠ The copilot\'s changes left 1 problem:Error in node "bye": Not connected to the start node.',
    );

    await user.click(screen.getByRole('button', { name: 'Undo these changes' }));
    expect(useEditor.getState().draft).toBe(before);
    expect(screen.queryByRole('button', { name: 'Undo these changes' })).not.toBeInTheDocument();
    expect(within(panel()).queryByRole('status')).not.toBeInTheDocument(); // undone, so no problem left
  });

  it('offers no undo once the agent has changed since', async () => {
    useCopilot.setState({ autoAccept: true });
    setChatStream(async (_request, onDelta) => {
      if (useCopilot.getState().messages.length < 3)
        return [{ id: 'a', name: 'update_agent', arguments: '{"name": "Copilot named"}' }];
      onDelta('Renamed it.');
    });
    const user = userEvent.setup();
    render(<App />);
    await user.type(box(), 'Rename the agent{Enter}');
    expect(await screen.findByRole('button', { name: 'Undo these changes' })).toBeInTheDocument();

    act(() => useEditor.getState().updateAgent({ name: 'Mine' }));
    expect(screen.queryByRole('button', { name: 'Undo these changes' })).not.toBeInTheDocument();
  });

  it("renders the copilot's Markdown, but not raw HTML, and leaves your own messages as typed", async () => {
    const user = userEvent.setup();
    setChatStream(async (_request, onDelta) => {
      onDelta('The agent **Clinic Front Desk** starts at `greeting`:\n\n- **book_appointment** leads to `collect_details`\n  - then `offer_times`\n\n');
      onDelta('<img src=x onerror="alert(1)"> See [the docs](https://example.com).');
    });
    render(<App />);
    await user.type(box(), 'Use **stars** please{Enter}');

    const reply = (await screen.findByText('Clinic Front Desk')).closest('.copilot-msg') as HTMLElement;
    expect(screen.getByText('Clinic Front Desk').tagName).toBe('STRONG');
    expect(reply.querySelector('code')).toHaveTextContent('greeting');
    expect(reply.querySelectorAll('li')).toHaveLength(2); // a nested list
    expect(reply.querySelector('img')).toBeNull(); // raw HTML isn't rendered
    expect(screen.getByRole('link', { name: 'the docs' })).toHaveAttribute('target', '_blank');
    expect(reply).not.toHaveTextContent('**');

    // What you type is shown as you typed it.
    expect(screen.getByText('Use **stars** please')).toBeInTheDocument();
  });

  it('attaches a file, sends it with the message, and shows it on the message', async () => {
    const user = userEvent.setup();
    const fake = fakeStream();
    render(<App />);

    const file = new File(['Agent: Thanks for calling.\nCaller: I need a refill.'], 'refill-call.txt', { type: 'text/plain' });
    await user.upload(screen.getByTestId('attachment-input'), file);
    const composer = within(panel());
    expect(await composer.findByText('refill-call.txt')).toBeInTheDocument();
    expect(composer.getByRole('button', { name: 'Send' })).toBeEnabled(); // no message needed

    await user.click(composer.getByRole('button', { name: 'Send' }));
    expect(fake.calls).toEqual([
      [
        {
          role: 'user',
          content: BUILD_FROM_ATTACHMENT,
          attachment: { name: 'refill-call.txt', text: 'Agent: Thanks for calling.\nCaller: I need a refill.' },
        },
      ],
    ]);
    // Shown on the sent message (with its size), and gone from the composer.
    expect(composer.getByText('refill-call.txt').closest('.copilot-msg--user')).not.toBeNull();
    expect(composer.getByText('· 2 lines')).toBeInTheDocument();
    expect(composer.queryByRole('button', { name: 'Remove refill-call.txt' })).toBeNull();
    fake.finish();
  });

  it('asks to check the agent against an attached file, not rebuild it, once the agent has edges', async () => {
    const user = userEvent.setup();
    const fake = fakeStream();
    render(<App />);
    act(() => useEditor.getState().addEdge(useEditor.getState().draft.initialNodeId));

    const text = 'Agent: Thanks for calling.\nCaller: I need a refill.';
    await user.upload(screen.getByTestId('attachment-input'), new File([text], 'refill-call.txt', { type: 'text/plain' }));
    const composer = within(panel());
    await composer.findByText('refill-call.txt');
    await user.click(composer.getByRole('button', { name: 'Send' }));
    expect(fake.calls).toEqual([
      [{ role: 'user', content: REVIEW_AGAINST_ATTACHMENT, attachment: { name: 'refill-call.txt', text } }],
    ]);
    fake.finish();
  });

  it("removes an attached file, and explains a file it can't use", async () => {
    const user = userEvent.setup();
    fakeStream();
    render(<App />);

    await user.upload(screen.getByTestId('attachment-input'), new File(['Agent: Hi'], 'call.txt'));
    await user.click(await screen.findByRole('button', { name: 'Remove call.txt' }));
    expect(screen.queryByText('call.txt')).toBeNull();
    expect(within(panel()).getByRole('button', { name: 'Send' })).toBeDisabled();

    await user.upload(screen.getByTestId('attachment-input'), new File([' '], 'empty.txt'));
    expect(await screen.findByRole('alert')).toHaveTextContent('"empty.txt" is empty.');
  });

  it('lists the calls the copilot simulated; View opens one in the call panel, ready to run again', async () => {
    const user = userEvent.setup();
    const sim = (name: string, over: object) => ({
      name,
      scenario: `${name}: you call.`,
      expected: 'Books.',
      lines: [
        { role: 'bot' as const, text: 'Hello.' },
        { role: 'user' as const, text: `I am ${name}.` },
      ],
      path: ['greeting'],
      edges: [],
      end: 'agent_ended' as const,
      metExpectedEnd: null,
      ...over,
    });
    useCopilot.setState({
      messages: [
        { role: 'user', content: 'Test it' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'simulate_calls', arguments: '{}' }] },
        {
          role: 'tool',
          toolCallId: 'c1',
          content: '{}',
          ok: true,
          summary: 'Simulated 3 calls; 1 ended somewhere other than expected; 1 failed.',
          simulations: [
            sim('Books', { path: ['greeting', 'confirm'], expectedEnd: 'confirm', metExpectedEnd: true }),
            sim('Declines', { path: ['greeting', 'confirm'], expectedEnd: 'arrange_callback', metExpectedEnd: false }),
            sim('Breaks', { end: null, error: 'OpenAI is down' }),
          ],
        },
        { role: 'assistant', content: 'One call went wrong.' },
      ],
    });
    render(<App />);

    const list = within(panel()).getByRole('list', { name: 'Simulated calls' });
    expect(within(panel()).getByText(/Simulated 3 calls; 1 ended somewhere other than expected; 1 failed\./)).toBeInTheDocument();
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      '✓Books — ended at confirmView',
      '✗Declines — ended at confirm, expected arrange_callbackView',
      '⚠Breaks — OpenAI is downView',
    ]);

    await user.click(within(within(list).getAllByRole('listitem')[1]).getByRole('button', { name: 'View' }));
    const call = screen.getByRole('region', { name: 'Call' });
    expect(within(call).getByText('Simulation ended')).toBeInTheDocument();
    expect(within(call).getByText('Declines: you call.')).toBeInTheDocument();
    expect(within(call).getByText('I am Declines.')).toBeInTheDocument();
    expect(within(call).getByText('The agent ended the call.')).toBeInTheDocument();
    expect(within(call).getByRole('button', { name: 'Run again' })).toBeInTheDocument();
  });
});
