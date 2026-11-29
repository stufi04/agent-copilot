import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type PointerEvent } from 'react';
import { useCall } from '../call/call';
import { useEditor } from '../model/store';
import { errorsIn, MIN_HEIGHT, useCopilot } from './copilot';
import { Markdown } from './Markdown';
import { outcome, type SimulationResult } from './simulations';
import { readAttachment, ATTACHMENT_ACCEPT, type Attachment } from './attachment';

/** The copilot chat, docked along the bottom of the editor. Collapses to its header bar. */
export function CopilotPanel() {
  const { messages, status, error, open, height, lastChange, leftProblems, progress, autoAccept, proposal, send, stop, clear, setOpen, setHeight, setAutoAccept } =
    useCopilot();
  // The copilot's last changes can be undone in one step while nothing has changed since.
  const canUndoChange = useEditor((s) => lastChange !== null && s.draft === lastChange);
  const undo = useEditor((s) => s.undo);
  // Of the problems the copilot left, the ones still there (fixed or undone ones drop off).
  const agent = useEditor((s) => s.draft);
  const problems = useMemo(() => {
    if (!leftProblems.length) return [];
    const now = new Set(errorsIn(agent));
    return leftProblems.filter((p) => now.has(p));
  }, [leftProblems, agent]);
  const [draft, setDraft] = useState('');
  const [attachment, setAttachment] = useState<Attachment | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const stickToBottom = useRef(true);
  const streaming = status === 'streaming';

  // Follow the reply as it streams in, unless the user has scrolled up to read.
  useLayoutEffect(() => {
    if (list.current && stickToBottom.current) list.current.scrollTop = list.current.scrollHeight;
  }, [messages, error, open, progress]);

  // Grow the message box with its text, up to a few lines.
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [draft, open]);

  const canSend = !!draft.trim() || !!attachment;
  const submit = () => {
    if (streaming || !canSend) return;
    stickToBottom.current = true;
    void send(draft, attachment ?? undefined);
    setDraft('');
    setAttachment(null);
    setFileError(null);
  };

  const attach = async (file: File | undefined) => {
    if (!file) return;
    const r = await readAttachment(file);
    if (r.ok) {
      setAttachment(r.attachment);
      setFileError(null);
      input.current?.focus();
    } else setFileError(r.error);
  };

  // Drop a file anywhere on the open panel.
  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer.types).includes('Files');
  const dropProps = {
    onDragOver: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setDragging(true);
    },
    onDragLeave: (e: DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
    },
    onDrop: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setDragging(false);
      void attach(e.dataTransfer.files[0]);
    },
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  // Drag the top edge to resize; the canvas above gives up the space.
  const startResize = (e: PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = height;
    const max = () => Math.max(MIN_HEIGHT, window.innerHeight * 0.75);
    const onMove = (ev: globalThis.PointerEvent) => setHeight(Math.min(max(), startHeight + (startY - ev.clientY)));
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      document.body.classList.remove('is-resizing-copilot');
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    document.body.classList.add('is-resizing-copilot');
  };

  return (
    <section
      className={`copilot ${open ? 'is-open' : ''} ${dragging ? 'is-dropping' : ''}`}
      aria-label="Copilot"
      style={open ? { height } : undefined}
      {...(open ? dropProps : {})}
    >
      {open && (
        <div
          className="copilot__resize"
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize copilot"
          onPointerDown={startResize}
        />
      )}
      <header className="copilot__head">
        <button type="button" className="copilot__toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <SparkIcon />
          <span>Copilot</span>
          <Chevron up={!open} />
        </button>
        {streaming && <span className="copilot__status muted">Writing…</span>}
        <label
          className="copilot__auto"
          title={
            autoAccept
              ? "The copilot's changes apply to the agent as it makes them"
              : "The copilot's changes are shown before and after, and apply only when you accept them"
          }
        >
          <input type="checkbox" checked={autoAccept} onChange={(e) => setAutoAccept(e.target.checked)} />
          Auto-accept changes
        </label>
        <button
          type="button"
          className="btn btn--ghost btn--small"
          disabled={messages.length === 0 && !error}
          onClick={() => {
            clear();
            setDraft('');
            setAttachment(null);
            setFileError(null);
            input.current?.focus();
          }}
        >
          New chat
        </button>
      </header>

      {open && (
        <>
          <div
            className="copilot__messages"
            ref={list}
            aria-live="polite"
            onScroll={(e) => {
              const el = e.currentTarget;
              stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
            }}
          >
            {messages.length === 0 && !error && (
              <p className="copilot__empty muted">
                Ask the copilot about your agent, or ask it to change it: "add a branch for callers who want to cancel",
                "rename collect_details", "build me a pharmacy refill agent". You'll see the graph change, and one undo
                takes back everything it did in a reply. Or attach a file (📎, or drop it here): a client's
                guidelines or a real call's transcript, to build an agent from or to check this one against.
              </p>
            )}
            {messages.map((m, i) => {
              const last = i === messages.length - 1;
              if (m.role === 'review')
                return (
                  <p key={i} className={`copilot-check ${m.accepted ? 'copilot-review--accepted' : 'copilot-review--rejected'}`}>
                    {m.accepted ? '✓ You accepted these changes.' : '✗ You rejected these changes.'}
                  </p>
                );
              if (m.role === 'check')
                return (
                  <p key={i} className="copilot-check">
                    Checked the agent: these changes left {plural(m.problems.length, 'problem')}. Asking the copilot to fix{' '}
                    {m.problems.length === 1 ? 'it' : 'them'}.
                  </p>
                );
              if (m.role === 'tool' && m.simulations)
                return <SimulationList key={i} summary={m.summary} results={m.simulations} />;
              if (m.role === 'tool')
                return (
                  <p key={i} className={`copilot-edit ${m.ok ? '' : 'copilot-edit--failed'}`}>
                    <span aria-hidden="true">{m.ok ? '✓' : '✗'}</span> {m.summary}
                  </p>
                );
              if (m.role === 'assistant' && !m.content)
                return streaming && last ? (
                  <div key={i} className="copilot-msg copilot-msg--assistant">
                    <span className="copilot-msg__typing">…</span>
                  </div>
                ) : null; // a step that only edited the graph: its edits are listed below it
              return (
                <div key={i} className={`copilot-msg copilot-msg--${m.role}`}>
                  {m.role === 'assistant' ? <Markdown text={m.content} /> : m.content}
                  {m.role === 'user' && m.attachment && <AttachmentChip attachment={m.attachment} />}
                </div>
              );
            })}
            {proposal && !streaming && (
              <p className="copilot-progress" role="status">
                Changes ready for review: accept or reject them above, or ask for tweaks.
              </p>
            )}
            {progress && streaming && (
              <p className="copilot-progress" role="status">
                {progress}
              </p>
            )}
            {problems.length > 0 && !streaming && (
              <div className="copilot__problems" role="status">
                <strong>⚠ The copilot's changes left {plural(problems.length, 'problem')}:</strong>
                <ul>
                  {problems.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
                Fix {problems.length === 1 ? 'it' : 'them'} on the graph, ask the copilot to try again, or undo its changes.
              </div>
            )}
            {canUndoChange && !streaming && (
              <button type="button" className="btn btn--small copilot__undo" onClick={undo}>
                Undo these changes
              </button>
            )}
            {error && (
              <p className="copilot__error" role="alert">
                {error}
              </p>
            )}
          </div>

          {(attachment || fileError) && (
            <div className="copilot__attachment">
              {attachment && <AttachmentChip attachment={attachment} onRemove={() => setAttachment(null)} />}
              {fileError && (
                <span className="copilot__file-error" role="alert">
                  {fileError}
                </span>
              )}
            </div>
          )}
          <form
            className="copilot__composer"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <input
              ref={fileInput}
              type="file"
              accept={ATTACHMENT_ACCEPT}
              hidden
              data-testid="attachment-input"
              onChange={(e) => {
                void attach(e.target.files?.[0]);
                e.target.value = ''; // so the same file can be attached again
              }}
            />
            <button
              type="button"
              className="btn btn--ghost copilot__attach"
              aria-label="Attach a file"
              title="Attach a call transcript or the client's guidelines (.txt, .md, .json, .vtt, .srt)"
              disabled={streaming}
              onClick={() => fileInput.current?.click()}
            >
              <ClipIcon />
            </button>
            <textarea
              ref={input}
              rows={1}
              value={draft}
              aria-label="Message the copilot"
              placeholder={
                attachment
                  ? 'Say what to do with the file, or just send (Enter)'
                  : 'Ask the copilot… (Enter to send, Shift+Enter for a new line)'
              }
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={onKeyDown}
            />
            {streaming ? (
              <button type="button" className="btn" onClick={stop}>
                Stop
              </button>
            ) : (
              <button type="submit" className="btn btn--primary" disabled={!canSend}>
                Send
              </button>
            )}
          </form>
        </>
      )}
    </section>
  );
}

function AttachmentChip({ attachment, onRemove }: { attachment: Attachment; onRemove?: () => void }) {
  const lines = attachment.text.split('\n').length;
  return (
    <span className="copilot-file" title={attachment.name}>
      <span aria-hidden="true">📄</span>
      <span className="copilot-file__name">{attachment.name}</span>
      <span className="muted">· {plural(lines, 'line')}</span>
      {onRemove && (
        <button type="button" className="copilot-file__remove" aria-label={`Remove ${attachment.name}`} onClick={onRemove}>
          ×
        </button>
      )}
    </span>
  );
}

function ClipIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M13.5 7.5l-5.6 5.6a3.5 3.5 0 01-5-5l6-6a2.3 2.3 0 013.3 3.3l-6 6a1.2 1.2 0 01-1.7-1.7l5.4-5.4" />
    </svg>
  );
}

function SparkIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
      <path d="M8 1.5l1.6 4.1 4.4 1.4-4.4 1.4L8 12.5 6.4 8.4 2 7l4.4-1.4z" />
      <path d="M13 11l.6 1.4 1.4.6-1.4.6L13 15l-.6-1.4-1.4-.6 1.4-.6z" />
    </svg>
  );
}

function Chevron({ up }: { up: boolean }) {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={up ? 'M4 10l4-4 4 4' : 'M4 6l4 4 4-4'} />
    </svg>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The calls simulate_calls ran: each with how it went, and a button to read it in the call panel. */
function SimulationList({ summary, results }: { summary: string; results: SimulationResult[] }) {
  const live = useCall((s) => s.status === 'connecting' || s.status === 'connected');
  const agentName = useEditor((s) => s.draft.name);
  const mark = (r: SimulationResult) => (r.error ? '⚠' : r.metExpectedEnd === false ? '✗' : r.metExpectedEnd ? '✓' : '•');

  return (
    <div className="copilot-sims">
      <p className="copilot-edit">
        <span aria-hidden="true">✓</span> {summary}
      </p>
      <ul aria-label="Simulated calls">
        {results.map((r, i) => (
          <li key={i} className={`copilot-sim ${r.error || r.metExpectedEnd === false ? 'copilot-sim--off' : ''}`}>
            <span aria-hidden="true">{mark(r)}</span>
            <span className="copilot-sim__text" title={r.scenario}>
              <strong>{r.name}</strong> <span className="muted">— {outcome(r)}</span>
            </span>
            <button
              type="button"
              className="btn btn--small"
              disabled={live}
              title={live ? 'A call is on' : 'Read this call in the call panel, and run it again from there'}
              onClick={() =>
                useCall.getState().show({ agentName, scenario: r.scenario, lines: r.lines, endReason: r.end, error: r.error })
              }
            >
              View
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
