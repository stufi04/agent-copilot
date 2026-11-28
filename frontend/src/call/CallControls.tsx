import { useEffect, useRef, useState } from 'react';
import { downloadText, exportAgent } from '../model/export';
import { useEditor } from '../model/store';
import { useCall, type EndReason } from './call';
import { formatTranscript, transcriptFileName } from './transcript';

const callAgent = () => exportAgent(useEditor.getState().draft);

/** The scenario last simulated, offered again next time (kept across reloads). */
const LAST_SCENARIO_KEY = 'agent-editor:last-scenario';
export const SCENARIO_PLACEHOLDER =
  'A new patient who wants a check-up next week, mornings only. Turns down the first time offered.';

/**
 * "Speak to agent" and "Simulate call" under the title; "Hang up" (or "Stop") while a call
 * is on. "Simulate call" opens a box for the caller's scenario first.
 */
export function CallButtons({ blocked }: { blocked: boolean }) {
  const status = useCall((s) => s.status);
  const simulated = useCall((s) => s.scenario !== null);
  const start = useCall((s) => s.start);
  const hangUp = useCall((s) => s.hangUp);
  const [composing, setComposing] = useState(false);

  if (status === 'connecting' || status === 'connected') {
    return (
      <button type="button" className="btn btn--hangup" onClick={() => void hangUp()}>
        <span className={`call-dot ${status === 'connected' ? 'call-dot--live' : ''}`} aria-hidden="true" />
        {status === 'connecting' ? 'Connecting… (cancel)' : simulated ? 'Stop simulation' : 'Hang up'}
      </button>
    );
  }
  const why = 'Fix the errors before calling the agent';
  return (
    <>
      <div className="call-buttons">
        <button
          type="button"
          className="btn btn--call"
          disabled={blocked}
          title={blocked ? why : 'Start a voice call with this agent (uses your microphone)'}
          onClick={() => void start(callAgent())}
        >
          <MicIcon />
          Speak to agent
        </button>
        <button
          type="button"
          className="btn"
          disabled={blocked}
          aria-expanded={composing}
          title={blocked ? why : 'An AI plays the caller from a scenario you describe, in text'}
          onClick={() => setComposing((c) => !c)}
        >
          <BotIcon />
          Simulate call
        </button>
      </div>
      {composing && !blocked && (
        <ScenarioForm
          onCancel={() => setComposing(false)}
          onStart={(scenario) => {
            setComposing(false);
            localStorage.setItem(LAST_SCENARIO_KEY, scenario);
            void start(callAgent(), { scenario });
          }}
        />
      )}
    </>
  );
}

function ScenarioForm({ onStart, onCancel }: { onStart(scenario: string): void; onCancel(): void }) {
  const [scenario, setScenario] = useState(() => localStorage.getItem(LAST_SCENARIO_KEY) ?? '');
  const ready = scenario.trim().length > 0;
  const submit = () => {
    if (ready) onStart(scenario.trim());
  };

  return (
    <form
      className="scenario-form"
      aria-label="Simulate a call"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <label className="field">
        <span className="field__label">Caller scenario</span>
        <textarea
          autoFocus
          rows={3}
          value={scenario}
          placeholder={SCENARIO_PLACEHOLDER}
          onChange={(e) => setScenario(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              submit();
            } else if (e.key === 'Escape') onCancel();
          }}
        />
        <span className="field__hint">
          Who's calling and what they want. An AI plays the caller; the agent runs as in a real call, in text.
        </span>
      </label>
      <div className="scenario-form__actions">
        <button type="button" className="btn btn--small" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="btn btn--small btn--primary" disabled={!ready}>
          Start simulation
        </button>
      </div>
    </form>
  );
}

const STATUS_TEXT = {
  voice: { idle: '', connecting: 'Connecting…', connected: 'On a call', ended: 'Call ended', error: "Couldn't start the call" },
  simulated: {
    idle: '',
    connecting: 'Starting simulation…',
    connected: 'Simulated call',
    ended: 'Simulation ended',
    error: 'Simulation failed',
  },
};

const END_TEXT: Record<EndReason, string> = {
  agent_ended: 'The agent ended the call.',
  caller_hung_up: 'The caller hung up.',
  max_turns: 'Stopped: the call went on too long without ending.',
};

/** The conversation, under the call buttons while a call is on (and after, until closed). */
export function CallPanel({ blocked }: { blocked: boolean }) {
  const { status, lines, activeNode, error, agentName, scenario, endReason, startedAt, start, dismiss } = useCall();
  const body = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (body.current) body.current.scrollTop = body.current.scrollHeight; // keep the latest line in view
  }, [lines, endReason]);

  if (status === 'idle') return null;
  const live = status === 'connecting' || status === 'connected';
  const simulated = scenario !== null;
  const text = formatTranscript(lines);
  const placeholder = simulated
    ? 'The agent is picking up…'
    : status === 'connecting'
      ? 'Allow the microphone if asked.'
      : 'Say hello. The agent is listening.';
  // A call that broke off keeps its transcript: the error then shows after it, not instead.
  const errorLine = error && (
    <p className="call-panel__error" role="alert">
      {error}
    </p>
  );

  const onExport = () =>
    downloadText(transcriptFileName(agentName, new Date(startedAt ?? Date.now())), text + '\n');

  return (
    <section className={`call-panel call-panel--${status}`} aria-label="Call">
      <header className="call-panel__head">
        <span className={`call-dot ${status === 'connected' ? 'call-dot--live' : ''}`} aria-hidden="true" />
        <strong>{STATUS_TEXT[simulated ? 'simulated' : 'voice'][status]}</strong>
        {agentName && <span className="muted call-panel__agent">{agentName}</span>}
        {!live && (
          <button type="button" className="icon-btn" aria-label="Close call panel" onClick={dismiss}>
            ×
          </button>
        )}
      </header>
      {scenario && (
        <p className="call-panel__scenario" title={scenario}>
          <span className="muted">Caller:</span> {scenario}
        </p>
      )}
      {activeNode && (
        <p className="call-panel__node">
          Now in <strong>{activeNode}</strong>
        </p>
      )}
      <div className="call-panel__body" ref={body}>
        {lines.length === 0 && (errorLine || <p className="muted">{placeholder}</p>)}
        {lines.map((l, i) => (
          <p key={i} className={`call-line call-line--${l.role}`}>
            <span className="call-line__who">{l.role === 'bot' ? 'Agent' : simulated ? 'Caller' : 'You'}</span>
            <span>
              {l.text}
              {l.interim && <span className="call-line__interim"> {l.interim}</span>}
            </span>
          </p>
        ))}
        {lines.length > 0 && errorLine}
        {status === 'ended' && endReason && <p className="call-panel__end muted">{END_TEXT[endReason]}</p>}
      </div>
      {live && <p className="call-panel__foot muted">Edits made now apply to the next call.</p>}
      {!live && (text || simulated) && (
        <footer className="call-panel__foot call-panel__actions">
          {simulated && (
            <button
              type="button"
              className="btn btn--small"
              disabled={blocked}
              title={blocked ? 'Fix the errors before calling the agent' : 'Run the same scenario against the agent as it is now'}
              onClick={() => void start(callAgent(), { scenario: scenario! })}
            >
              Run again
            </button>
          )}
          {text && (
            <button
              type="button"
              className="btn btn--small"
              title="Download the transcript as text (Agent: … / Caller: …), ready to attach in the copilot chat"
              onClick={onExport}
            >
              Export transcript
            </button>
          )}
        </footer>
      )}
    </section>
  );
}

function MicIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
      <rect x="5.5" y="1.5" width="5" height="8.5" rx="2.5" />
      <path d="M3 8a5 5 0 0 0 10 0M8 13v1.5" />
    </svg>
  );
}

function BotIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2.5" y="5" width="11" height="8" rx="2" />
      <path d="M8 5V2.5M6 9h.01M10 9h.01" />
    </svg>
  );
}
