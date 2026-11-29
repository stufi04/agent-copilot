import { describe, expect, it } from 'vitest';
import { fakeConnection } from '../test/fakeCall';
import { useCall } from './call';
import { parseAttachment } from '../copilot/attachment';
import { addBotSpeech, addUserSpeech, formatTranscript, transcriptFileName, type Line } from './transcript';

describe('transcript', () => {
  it('interim guesses replace each other; the final text replaces the guess', () => {
    let lines: Line[] = [];
    lines = addUserSpeech(lines, 'I want', false);
    lines = addUserSpeech(lines, 'I want to book', false);
    expect(lines).toEqual([{ role: 'user', text: '', interim: 'I want to book' }]);
    lines = addUserSpeech(lines, 'I want to book an appointment.', true);
    expect(lines).toEqual([{ role: 'user', text: 'I want to book an appointment.' }]);
  });

  it('consecutive pieces from the same speaker join into one line', () => {
    let lines: Line[] = [];
    lines = addBotSpeech(lines, 'Hello!');
    lines = addBotSpeech(lines, 'How can I help?');
    lines = addUserSpeech(lines, 'Book', true);
    lines = addUserSpeech(lines, 'a visit', false);
    expect(lines).toEqual([
      { role: 'bot', text: 'Hello! How can I help?' },
      { role: 'user', text: 'Book', interim: 'a visit' },
    ]);
    lines = addUserSpeech(lines, 'a visit please', true);
    lines = addBotSpeech(lines, 'Sure.');
    expect(lines.map((l) => l.text)).toEqual(['Hello! How can I help?', 'Book a visit please', 'Sure.']);
  });

  it('ignores empty text', () => {
    expect(addBotSpeech([], '  ')).toEqual([]);
    expect(addUserSpeech([], '', true)).toEqual([]);
  });

  it('exports as Agent/Caller lines, leaving out unfinished guesses', () => {
    const lines: Line[] = [
      { role: 'bot', text: 'Hello! How can I help?' },
      { role: 'user', text: 'Book a visit please', interim: 'for' },
      { role: 'bot', text: 'Sure.' },
      { role: 'user', text: '', interim: 'tomorrow' },
    ];
    const text = formatTranscript(lines);
    expect(text).toBe('Agent: Hello! How can I help?\nCaller: Book a visit please\nAgent: Sure.');
    // The copilot reads the exported file back as it is.
    expect(parseAttachment('call.txt', text + '\n')).toEqual({ ok: true, attachment: { name: 'call.txt', text } });
  });

  it('names the file after the agent and when the call started', () => {
    expect(transcriptFileName('Prosper Scheduler', new Date(2026, 10, 28, 9, 5))).toBe('prosper_scheduler_call_2026-11-28_0905.txt');
    expect(transcriptFileName(null, new Date(2026, 0, 2, 14, 30))).toBe('agent_call_2026-01-02_1430.txt');
  });
});

describe('useCall', () => {
  const agent = { name: 'Clinic' };

  it('connects with the agent, follows speech and nodes, and ends on hang up', async () => {
    const fake = fakeConnection();
    const call = useCall.getState().start(agent);
    expect(useCall.getState()).toMatchObject({ status: 'connecting', agentName: 'Clinic' });
    fake.ready();
    await call;
    expect(fake.connectedWith).toEqual([agent]);
    expect(useCall.getState().status).toBe('connected');

    fake.events.node('Greeting');
    fake.events.botSpeech('Hi there.');
    fake.events.userSpeech('Hello', true);
    expect(useCall.getState()).toMatchObject({
      activeNode: 'Greeting',
      lines: [
        { role: 'bot', text: 'Hi there.' },
        { role: 'user', text: 'Hello' },
      ],
    });

    await useCall.getState().hangUp();
    expect(fake.disconnects).toBe(1);
    expect(useCall.getState()).toMatchObject({ status: 'ended', activeNode: null });
    expect(useCall.getState().lines).toHaveLength(2); // the transcript stays for reading
  });

  it('the agent hanging up (an end node) ends the call', async () => {
    const fake = fakeConnection();
    const call = useCall.getState().start(agent);
    fake.ready();
    await call;
    fake.events.node('Confirm');
    fake.events.disconnected();
    expect(useCall.getState()).toMatchObject({ status: 'ended', activeNode: null });
  });

  it('explains when the backend is not running', async () => {
    const fake = fakeConnection();
    const call = useCall.getState().start(agent);
    fake.fail(new TypeError('Failed to fetch'));
    await call;
    expect(useCall.getState()).toMatchObject({ status: 'error', error: expect.stringContaining('make run') });
  });

  it('a scenario makes it a simulated call, which says how it ended', async () => {
    const fake = fakeConnection();
    const call = useCall.getState().start(agent, { scenario: '  Wants to cancel.  ' });
    expect(fake.options).toEqual([{ scenario: 'Wants to cancel.' }]);
    expect(useCall.getState()).toMatchObject({ status: 'connecting', scenario: 'Wants to cancel.' });
    fake.ready();
    await call;
    fake.events.userSpeech('Cancel it.', true);
    fake.events.disconnected('caller_hung_up');
    expect(useCall.getState()).toMatchObject({ status: 'ended', endReason: 'caller_hung_up' });

    // A voice call afterwards is a voice call again.
    const voice = fakeConnection();
    const next = useCall.getState().start(agent);
    expect(voice.options).toEqual([{}]);
    expect(useCall.getState()).toMatchObject({ scenario: null, endReason: null, lines: [] });
    voice.ready();
    await next;
  });

  it('a call that breaks off keeps its transcript and shows why', async () => {
    const fake = fakeConnection();
    const call = useCall.getState().start(agent, { scenario: 'Anything.' });
    fake.ready();
    await call;
    fake.events.botSpeech('Hello.');
    fake.events.failed('OpenAI is down');
    expect(useCall.getState()).toMatchObject({ status: 'error', error: 'OpenAI is down', activeNode: null });
    expect(useCall.getState().lines).toHaveLength(1);
  });

  it('dismiss closes the panel only once the call is over', async () => {
    const fake = fakeConnection();
    const call = useCall.getState().start(agent);
    fake.ready();
    await call;
    useCall.getState().dismiss();
    expect(useCall.getState().status).toBe('connected');
    await useCall.getState().hangUp();
    useCall.getState().dismiss();
    expect(useCall.getState()).toMatchObject({ status: 'idle', lines: [] });
  });
});
