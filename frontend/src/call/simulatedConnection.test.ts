import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallEvents } from './call';
import { SIMULATE_URL, simulatedConnection } from './simulatedConnection';

/** Records what the connection reports, in order. */
function recorder() {
  const log: unknown[][] = [];
  const events: CallEvents = {
    userSpeech: (text, final) => log.push(['caller', text, final]),
    botSpeech: (text) => log.push(['agent', text]),
    node: (name) => log.push(['node', name]),
    disconnected: (reason) => log.push(['ended', reason]),
    failed: (message) => log.push(['failed', message]),
  };
  return { log, events };
}

/** A streamed NDJSON response, cut into chunks that don't line up with the lines. */
function ndjson(events: object[], chunkSize = 7) {
  const text = events.map((e) => JSON.stringify(e) + '\n').join('');
  const bytes = new TextEncoder().encode(text);
  return new Response(
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += chunkSize) controller.enqueue(bytes.slice(i, i + chunkSize));
        controller.close();
      },
    }),
    { headers: { 'Content-Type': 'application/x-ndjson' } },
  );
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('simulatedConnection', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('posts the agent and scenario, and plays the stream back as call events', async () => {
    const fetch = vi.fn(async () =>
      ndjson([
        { type: 'node', node: 'greeting' },
        { type: 'agent', text: 'Book, reschedule or cancel?' },
        { type: 'caller', text: 'Cancel, please.' },
        { type: 'node', node: 'confirm_cancellation' },
        { type: 'end', reason: 'agent_ended' },
      ]),
    );
    vi.stubGlobal('fetch', fetch);
    const { log, events } = recorder();

    await simulatedConnection(events, 'Wants to cancel.').connect({ name: 'Clinic' });
    await vi.waitFor(() => expect(log.at(-1)).toEqual(['ended', 'agent_ended']));

    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(SIMULATE_URL);
    expect(JSON.parse(init.body as string)).toEqual({ agent: { name: 'Clinic' }, scenario: 'Wants to cancel.' });
    expect(log).toEqual([
      ['node', 'greeting'],
      ['agent', 'Book, reschedule or cancel?'],
      ['caller', 'Cancel, please.', true],
      ['node', 'confirm_cancellation'],
      ['ended', 'agent_ended'],
    ]);
  });

  it('reports an error from the backend mid-call, and a stream that stops without ending', async () => {
    vi.stubGlobal('fetch', async () => ndjson([{ type: 'agent', text: 'Hello.' }, { type: 'error', message: 'OpenAI is down' }]));
    const first = recorder();
    await simulatedConnection(first.events, 'x').connect({});
    await vi.waitFor(() => expect(first.log.at(-1)).toEqual(['failed', 'OpenAI is down']));

    vi.stubGlobal('fetch', async () => ndjson([{ type: 'agent', text: 'Hello.' }]));
    const second = recorder();
    await simulatedConnection(second.events, 'x').connect({});
    await vi.waitFor(() => expect(second.log.at(-1)?.[0]).toBe('failed'));
    expect(second.log.at(-1)?.[1]).toMatch(/cut off/);
  });

  it("fails to connect with the backend's reason when it refuses the call", async () => {
    vi.stubGlobal('fetch', async () => Response.json({ detail: "This agent can't run: no nodes" }, { status: 422 }));
    const { events } = recorder();
    await expect(simulatedConnection(events, 'x').connect({})).rejects.toThrow("This agent can't run: no nodes");
  });

  it('stopping it cancels the request without reporting a failure', async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      signal = init.signal!;
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ type: 'agent', text: 'Hi.' }) + '\n'));
          signal!.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')));
        },
      });
      return new Response(body);
    });
    const { log, events } = recorder();
    const conn = simulatedConnection(events, 'x');
    await conn.connect({});
    await vi.waitFor(() => expect(log).toEqual([['agent', 'Hi.']]));
    await conn.disconnect();
    await settle();
    expect(signal!.aborted).toBe(true);
    expect(log).toEqual([['agent', 'Hi.']]);
  });
});
