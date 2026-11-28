import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import newAgent from '../e2e/fixtures/new_agent.json';
import App from './App';
import { exportAgent } from './model/export';
import { fakeConnection } from './test/fakeCall';
import { buildExampleFlow, buildTree, draft } from './test/helpers';

// The [+] buttons are revealed by CSS :hover, which jsdom doesn't apply. They're
// always in the DOM though, so the tests click them directly.
//
// Elements on the canvas are clicked with fireEvent rather than user-event: React
// Flow's d3-zoom pane handles mousedown, and user-event's synthetic mousedown has no
// `view`, which d3 dereferences. Forms and the top bar use user-event as normal.
const canvasClick = (el: HTMLElement) => fireEvent.click(el);
const plus = (name: 'Add an edge' | 'Add the target node') =>
  canvasClick(screen.getByRole('button', { name }));

function setup() {
  const user = userEvent.setup();
  render(<App />);
  return { user, panel: () => screen.queryByRole('complementary') };
}

const graphNode = (name: string) => screen.getByText(name, { selector: '.agent-node__name' });
const graphPill = (label: string) => screen.getByText(label, { selector: '.edge-pill__label' });
const panelHeading = () => screen.queryByRole('heading', { level: 2 })?.textContent ?? null;

describe('App', () => {
  it('opens on a single Greeting node with no panel', () => {
    setup();
    expect(graphNode('Greeting')).toBeInTheDocument();
    expect(screen.getByText('start')).toBeInTheDocument();
    expect(document.querySelectorAll('.edge-pill')).toHaveLength(0);
    expect(panelHeading()).toBeNull();
  });

  it('clicking a node opens its form in the side panel; Esc and × close it', async () => {
    const { user } = setup();
    canvasClick(graphNode('Greeting'));
    expect(panelHeading()).toBe('Node');
    expect(screen.getByLabelText('Name')).toHaveValue('Greeting');

    await user.keyboard('{Escape}');
    expect(panelHeading()).toBeNull();

    canvasClick(graphNode('Greeting'));
    await user.click(screen.getByRole('button', { name: 'Close panel' }));
    expect(panelHeading()).toBeNull();
  });

  it('editing the node name in the panel updates the graph', async () => {
    const { user } = setup();
    canvasClick(graphNode('Greeting'));
    const name = screen.getByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Welcome');
    expect(graphNode('Welcome')).toBeInTheDocument();
  });

  it('[+] under a node adds an edge and opens the edge panel', async () => {
    const { user } = setup();
    plus('Add an edge');

    expect(graphPill('edge_1')).toBeInTheDocument();
    expect(panelHeading()).toBe('Edge');
    expect(screen.getByText(/no target yet/)).toBeInTheDocument();

    const fn = screen.getByLabelText(/^Function name/);
    await user.clear(fn);
    await user.type(fn, 'choose_intent');
    expect(graphPill('choose_intent')).toBeInTheDocument();
  });

  it('[+] under a dangling edge adds its target node, then disappears', async () => {
    const { user } = setup();
    plus('Add an edge');
    plus('Add the target node');

    expect(graphNode('node_1')).toBeInTheDocument();
    expect(panelHeading()).toBe('Node');
    expect(screen.queryByRole('button', { name: 'Add the target node' })).toBeNull();

    // The edge panel now shows the route, with links to both ends.
    canvasClick(graphPill('edge_1'));
    const route = document.querySelector('.route') as HTMLElement;
    expect(within(route).getByRole('button', { name: 'Greeting' })).toBeInTheDocument();
    await user.click(within(route).getByRole('button', { name: 'node_1' }));
    expect(panelHeading()).toBe('Node');
    expect(screen.getByLabelText('Name')).toHaveValue('node_1');
  });

  it('adds and fills edge fields', async () => {
    const { user } = setup();
    plus('Add an edge');
    await user.click(screen.getByRole('button', { name: '+ Add field' }));
    await user.type(screen.getByPlaceholderText('name'), 'intent');
    await user.type(screen.getByPlaceholderText(/allowed values/), 'book, cancel');

    const [edge] = Object.values(draft().edges);
    expect(edge.properties[0]).toMatchObject({ key: 'intent', enumText: 'book, cancel', required: true });

    await user.selectOptions(screen.getByRole('combobox'), 'boolean');
    expect(screen.queryByPlaceholderText(/allowed values/)).toBeNull(); // enums are string-only

    await user.click(screen.getByRole('button', { name: 'Remove field' }));
    expect(Object.values(draft().edges)[0].properties).toEqual([]);
  });

  it('shows validation inline and outlines invalid elements', async () => {
    const { user } = setup();
    expect(graphNode('Greeting').closest('.agent-node')).toHaveClass('has-error');
    canvasClick(graphNode('Greeting'));
    expect(screen.getByText('Task message is required.')).toBeInTheDocument();

    await user.type(screen.getByLabelText(/^Task message/), 'Say hello.');
    expect(screen.queryByText('Task message is required.')).toBeNull();
    expect(graphNode('Greeting').closest('.agent-node')).toHaveClass('has-error'); // still a leaf that doesn't end the call
    expect(screen.getByText(/Every branch must end the call/)).toBeInTheDocument();

    await user.click(screen.getByRole('checkbox', { name: /Ends the call/ }));
    expect(screen.queryByText(/Every branch must end the call/)).toBeNull();
    expect(graphNode('Greeting').closest('.agent-node')).not.toHaveClass('has-error');
  });

  it('the problems list jumps to the element with the issue', async () => {
    const { user } = setup();
    await user.click(screen.getByRole('button', { name: '2 errors, 0 warnings' }));
    await user.click(screen.getByRole('button', { name: /Task message is required/ }));
    expect(panelHeading()).toBe('Node');
    expect(screen.getByLabelText('Name')).toHaveValue('Greeting');
  });

  it('enables Export JSON only once the agent is valid, and downloads it', async () => {
    const { user } = setup();
    const exportBtn = screen.getByRole('button', { name: 'Export JSON' });
    expect(exportBtn).toBeDisabled();

    buildExampleFlow();
    expect(await screen.findByRole('button', { name: '✓ Valid' })).toBeInTheDocument();
    expect(exportBtn).toBeEnabled();

    const createObjectURL = vi.fn(() => 'blob:agent');
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    await user.click(exportBtn);
    expect(click).toHaveBeenCalledOnce();
    const anchor = click.mock.contexts[0] as HTMLAnchorElement;
    expect(anchor.download).toBe('prosper_scheduler.json');
    const blob = (createObjectURL.mock.calls[0] as unknown as [Blob])[0];
    expect(JSON.parse(await blob.text())).toMatchObject({ name: 'Prosper Scheduler', initial_node: 'greeting' });
  });

  it('top bar: agent name and settings cog left, editor controls centre, actions right', () => {
    setup();
    const names = (el: Element) => within(el as HTMLElement).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent);
    const [left, centre, right] = document.querySelector('.top-bar')!.children;
    expect(names(left)).toEqual(['New agent', 'Agent settings']);
    expect(centre).toBe(screen.getByRole('toolbar', { name: 'Editor controls' }));
    expect(names(centre)).toEqual(['Undo', 'Redo', 'Reset']);
    expect(names(right)).toEqual(['2 errors, 0 warnings', 'Import JSON', 'Export JSON']);
    // The call buttons sit on the canvas, top-left, under the title; the conversation shows below them.
    expect(names(document.querySelector('.call-dock')!.firstElementChild!)).toEqual(['Speak to agent', 'Simulate call']);
  });

  it('Agent settings opens the agent form', async () => {
    const { user } = setup();
    await user.click(screen.getByRole('button', { name: 'Agent settings' }));
    expect(panelHeading()).toBe('Agent settings');
    const name = screen.getByLabelText('Agent name');
    await user.clear(name);
    await user.type(name, 'Clinic bot');
    expect(screen.getByRole('button', { name: 'Clinic bot' })).toBeInTheDocument(); // top-bar title
  });

  it('deleting asks for confirmation and removes the subtree', async () => {
    const { user } = setup();
    plus('Add an edge');
    plus('Add the target node');
    canvasClick(graphPill('edge_1'));

    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false);
    await user.click(screen.getByRole('button', { name: 'Delete edge' }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('and the 1 node(s) it leads to'));
    expect(graphPill('edge_1')).toBeInTheDocument();

    confirm.mockReturnValueOnce(true);
    await user.click(screen.getByRole('button', { name: 'Delete edge' }));
    expect(document.querySelectorAll('.edge-pill')).toHaveLength(0);
    expect(screen.queryByText('node_1')).toBeNull();
    expect(panelHeading()).toBeNull();
  });

  it('the start node cannot be deleted', async () => {
    setup();
    canvasClick(graphNode('Greeting'));
    expect(screen.queryByRole('button', { name: 'Delete node' })).toBeNull();
    expect(screen.getByText(/start node/)).toBeInTheDocument();
  });

  it('Reset discards the agent after confirmation', async () => {
    const { user } = setup();
    plus('Add an edge');
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await user.click(screen.getByRole('button', { name: 'Reset' }));
    expect(document.querySelectorAll('.edge-pill')).toHaveLength(0);
    expect(graphNode('Greeting')).toBeInTheDocument();
  });

  it('the start node is not draggable; other nodes and edges are', () => {
    buildTree();
    setup();
    const wrapper = (el: HTMLElement) => el.closest('.react-flow__node')!;
    expect(wrapper(graphNode('Greeting'))).not.toHaveClass('draggable');
    expect(wrapper(graphNode('A'))).toHaveClass('draggable');
    expect(wrapper(graphPill('a'))).toHaveClass('draggable');
  });

  describe('Import JSON', () => {
    const jsonFile = (data: unknown, name = 'agent.json') =>
      new File([typeof data === 'string' ? data : JSON.stringify(data)], name, { type: 'application/json' });
    const fileInput = () => screen.getByLabelText('Import agent JSON file');

    it('sits next to Export and builds the graph from the file', async () => {
      const { user } = setup();
      const buttons = screen.getAllByRole('button').map((b) => b.textContent);
      expect(buttons.indexOf('Import JSON')).toBe(buttons.indexOf('Export JSON') - 1);

      await user.upload(fileInput(), jsonFile(newAgent, 'new_agent.json'));

      for (const name of ['Greeting', 'Collect Details', 'Offer Times', 'Confirm']) expect(graphNode(name)).toBeInTheDocument();
      for (const fn of ['choose_intent', 'record_details', 'select_time']) expect(graphPill(fn)).toBeInTheDocument();
      expect(screen.getByRole('status')).toHaveTextContent('Imported "New agent": 4 nodes, 3 edges.');
      expect(screen.getByRole('button', { name: '✓ Valid' })).toBeInTheDocument();
    });

    it('the imported agent is fully editable', async () => {
      const { user } = setup();
      await user.upload(fileInput(), jsonFile(newAgent));
      canvasClick(graphPill('select_time'));
      expect(screen.getByLabelText(/^Function name/)).toHaveValue('select_time');
      expect(screen.getByPlaceholderText(/allowed values/)).toHaveValue('Tuesday 10 AM, Thursday 2 PM');
      const confirmCard = graphNode('Confirm').closest('.agent-node') as HTMLElement;
      canvasClick(within(confirmCard).getByRole('button', { name: 'Add an edge' })); // [+] works on imported nodes
      expect(document.querySelectorAll('.edge-pill')).toHaveLength(4);
    });

    it('asks before replacing an agent with work in it, and keeps it if you cancel', async () => {
      const { user } = setup();
      plus('Add an edge');
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);

      await user.upload(fileInput(), jsonFile(newAgent, 'new_agent.json'));
      expect(confirm).toHaveBeenCalledWith('Replace "New agent" with the agent from new_agent.json?');
      expect(graphPill('edge_1')).toBeInTheDocument();
      expect(screen.queryByText('Collect Details')).toBeNull();

      confirm.mockReturnValue(true);
      await user.upload(fileInput(), jsonFile(newAgent, 'new_agent.json'));
      expect(graphNode('Collect Details')).toBeInTheDocument();
      expect(screen.queryByText('edge_1')).toBeNull();
    });

    it('does not ask when the current agent is still blank', async () => {
      const { user } = setup();
      const confirm = vi.spyOn(window, 'confirm');
      await user.upload(fileInput(), jsonFile(newAgent));
      expect(confirm).not.toHaveBeenCalled();
    });

    it('shows why a file was rejected and leaves the graph alone', async () => {
      const { user } = setup();
      await user.upload(fileInput(), jsonFile('{ not json', 'broken.json'));
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent("Couldn't import broken.json");
      expect(alert).toHaveTextContent('Not valid JSON');
      expect(graphNode('Greeting')).toBeInTheDocument();

      await user.click(within(alert).getByRole('button', { name: 'Dismiss' }));
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('lists warnings for anything changed on the way in', async () => {
      const { user } = setup();
      const withExtras = structuredClone(newAgent) as typeof newAgent & { nodes: Record<string, unknown>[] };
      withExtras.nodes[0].pre_actions = [{ type: 'tts_say', text: 'Hello!' }];
      await user.upload(fileInput(), jsonFile(withExtras));
      expect(screen.getByRole('status')).toHaveTextContent('"pre_actions" isn\'t supported by the editor yet and was dropped.');
    });
  });

  describe('Undo / Redo', () => {
    const undoBtn = () => screen.getByRole('button', { name: 'Undo' });
    const redoBtn = () => screen.getByRole('button', { name: 'Redo' });

    it('buttons are disabled until there is something to undo or redo', () => {
      setup();
      expect(undoBtn()).toBeDisabled();
      expect(redoBtn()).toBeDisabled();
      plus('Add an edge');
      expect(undoBtn()).toBeEnabled();
      expect(redoBtn()).toBeDisabled();
    });

    it('the buttons undo and redo adding an edge', async () => {
      const { user } = setup();
      plus('Add an edge');
      expect(graphPill('edge_1')).toBeInTheDocument();

      await user.click(undoBtn());
      expect(screen.queryByText('edge_1')).toBeNull();
      expect(panelHeading()).toBeNull(); // the edge's panel closed with it
      expect(redoBtn()).toBeEnabled();

      await user.click(redoBtn());
      expect(graphPill('edge_1')).toBeInTheDocument();
      expect(panelHeading()).toBe('Edge');
    });

    it('⌘Z / Ctrl+Z undo and ⇧⌘Z redo', async () => {
      const { user } = setup();
      plus('Add an edge');
      await user.keyboard('{Escape}');

      await user.keyboard('{Meta>}z{/Meta}');
      expect(screen.queryByText('edge_1')).toBeNull();
      await user.keyboard('{Meta>}{Shift>}z{/Shift}{/Meta}');
      expect(graphPill('edge_1')).toBeInTheDocument();
      await user.keyboard('{Control>}z{/Control}');
      expect(screen.queryByText('edge_1')).toBeNull();
    });

    it('typing a name is one step, and ⌘Z works while still in the field', async () => {
      const { user } = setup();
      canvasClick(graphNode('Greeting'));
      const name = screen.getByLabelText('Name');
      await user.clear(name);
      await user.type(name, 'Welcome');
      expect(graphNode('Welcome')).toBeInTheDocument();

      await user.keyboard('{Meta>}z{/Meta}'); // focus still in the field
      expect(name).toHaveValue('Greeting'); // clearing and retyping was one edit
      expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled();
      expect(graphNode('Greeting')).toBeInTheDocument();
    });

    it('undoing a delete brings the node back and opens it', async () => {
      buildTree();
      const { user } = setup();
      canvasClick(graphNode('A'));
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      await user.click(screen.getByRole('button', { name: /^Delete/ }));
      expect(screen.queryByText('B', { selector: '.agent-node__name' })).toBeNull();

      await user.click(undoBtn());
      expect(graphNode('A')).toBeInTheDocument();
      expect(graphNode('B')).toBeInTheDocument();
      expect(screen.getByLabelText('Name')).toHaveValue('A');
    });
  });

  describe('Speak to agent', () => {
    const speak = () => screen.getByRole('button', { name: 'Speak to agent' });
    const callPanel = () => screen.queryByRole('region', { name: 'Call' });

    it('is disabled until the agent is valid', () => {
      setup();
      expect(speak()).toBeDisabled();
      act(() => buildExampleFlow());
      expect(speak()).toBeEnabled();
    });

    it('calls the agent on screen, shows the transcript and lights up the active node', async () => {
      buildExampleFlow();
      const { user } = setup();
      const fake = fakeConnection();

      await user.click(speak());
      expect(fake.connectedWith).toEqual([exportAgent(draft())]);
      expect(within(callPanel()!).getByText('Connecting…')).toBeInTheDocument();
      await act(async () => fake.ready());
      expect(within(callPanel()!).getByText('On a call')).toBeInTheDocument();

      act(() => {
        fake.events.node('greeting');
        fake.events.botSpeech('Hello, how can I help?');
        fake.events.userSpeech('I need an appointment', true);
      });
      expect(within(callPanel()!).getByText('Hello, how can I help?')).toBeInTheDocument();
      expect(within(callPanel()!).getByText('I need an appointment')).toBeInTheDocument();
      expect(graphNode('greeting').closest('.agent-node')).toHaveClass('is-active');

      act(() => fake.events.node('collect_details'));
      expect(graphNode('greeting').closest('.agent-node')).not.toHaveClass('is-active');
      expect(graphNode('collect_details').closest('.agent-node')).toHaveClass('is-active');
      expect(within(callPanel()!).queryByRole('button', { name: 'Export transcript' })).toBeNull(); // only once it's over

      await user.click(screen.getByRole('button', { name: 'Hang up' }));
      expect(fake.disconnects).toBe(1);
      expect(within(callPanel()!).getByText('Call ended')).toBeInTheDocument();
      expect(document.querySelector('.agent-node.is-active')).toBeNull();
      expect(speak()).toBeEnabled(); // ready for another call

      const createObjectURL = vi.fn(() => 'blob:transcript');
      URL.createObjectURL = createObjectURL;
      URL.revokeObjectURL = vi.fn();
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      await user.click(within(callPanel()!).getByRole('button', { name: 'Export transcript' }));
      expect(click).toHaveBeenCalledOnce();
      expect((click.mock.contexts[0] as HTMLAnchorElement).download).toMatch(/^prosper_scheduler_call_\d{4}-\d\d-\d\d_\d{4}\.txt$/);
      const blob = (createObjectURL.mock.calls[0] as unknown as [Blob])[0];
      expect(await blob.text()).toBe('Agent: Hello, how can I help?\nCaller: I need an appointment\n');
      click.mockRestore();

      await user.click(screen.getByRole('button', { name: 'Close call panel' }));
      expect(callPanel()).toBeNull();
    });

    it('shows why a call could not start', async () => {
      buildExampleFlow();
      const { user } = setup();
      const fake = fakeConnection();
      await user.click(speak());
      await act(async () => fake.fail(new TypeError('Failed to fetch')));
      expect(screen.getByRole('alert')).toHaveTextContent('Couldn\'t reach the backend');
    });
  });

  describe('Simulate call', () => {
    const simulate = () => screen.getByRole('button', { name: 'Simulate call' });
    const callPanel = () => screen.queryByRole('region', { name: 'Call' });

    it('is disabled until the agent is valid', () => {
      setup();
      expect(simulate()).toBeDisabled();
      act(() => buildExampleFlow());
      expect(simulate()).toBeEnabled();
    });

    it('runs the agent against a scenario, shows the caller and the agent, and can run it again', async () => {
      buildExampleFlow();
      const { user } = setup();
      const fake = fakeConnection();

      await user.click(simulate());
      const form = screen.getByRole('form', { name: 'Simulate a call' });
      const start = within(form).getByRole('button', { name: 'Start simulation' });
      expect(start).toBeDisabled(); // needs a scenario
      await user.type(within(form).getByLabelText(/Caller scenario/), 'New patient, mornings only.');
      await user.click(start);

      expect(screen.queryByRole('form', { name: 'Simulate a call' })).toBeNull();
      expect(fake.connectedWith).toEqual([exportAgent(draft())]);
      expect(fake.options).toEqual([{ scenario: 'New patient, mornings only.' }]);
      expect(within(callPanel()!).getByText('Starting simulation…')).toBeInTheDocument();
      expect(within(callPanel()!).getByText('New patient, mornings only.')).toBeInTheDocument();
      await act(async () => fake.ready());
      expect(screen.getByRole('button', { name: 'Stop simulation' })).toBeInTheDocument();

      act(() => {
        fake.events.node('greeting');
        fake.events.botSpeech('Hello, how can I help?');
        fake.events.userSpeech('I need a check-up.', true);
      });
      const caller = within(callPanel()!).getByText('I need a check-up.').closest('.call-line')!;
      expect(caller).toHaveTextContent('Caller');
      expect(graphNode('greeting').closest('.agent-node')).toHaveClass('is-active');

      act(() => fake.events.disconnected('caller_hung_up'));
      expect(within(callPanel()!).getByText('Simulation ended')).toBeInTheDocument();
      expect(within(callPanel()!).getByText('The caller hung up.')).toBeInTheDocument();
      expect(within(callPanel()!).getByRole('button', { name: 'Export transcript' })).toBeInTheDocument();

      // Run again: the same scenario, against the agent as it is now.
      const again = fakeConnection();
      await user.click(within(callPanel()!).getByRole('button', { name: 'Run again' }));
      expect(again.options).toEqual([{ scenario: 'New patient, mornings only.' }]);
      await act(async () => again.ready());
      await user.click(screen.getByRole('button', { name: 'Stop simulation' }));
      expect(again.disconnects).toBe(1);

      // The scenario is offered again next time.
      await user.click(screen.getByRole('button', { name: 'Close call panel' }));
      await user.click(simulate());
      expect(screen.getByLabelText(/Caller scenario/)).toHaveValue('New patient, mornings only.');
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('form', { name: 'Simulate a call' })).toBeNull();
    });
  });
});

