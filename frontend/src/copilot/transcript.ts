// Reading a call transcript the user attaches in the copilot chat, so the copilot can
// build an agent from it. Accepts plain text ("Agent: ... / Caller: ..."), JSON lists of
// turns ([{role, content}], or {messages: [...]}, with speaker/text spellings too), and
// WebVTT/SRT captions (timestamps and cue numbers are dropped).

export interface Transcript {
  name: string;
  text: string;
}

/** Longest transcript we send: about 20k tokens, re-sent with every step of a reply. */
export const MAX_TRANSCRIPT_CHARS = 80_000;
export const TRANSCRIPT_ACCEPT = '.txt,.md,.json,.vtt,.srt,text/plain,application/json';

export type ReadResult = { ok: true; transcript: Transcript } | { ok: false; error: string };

export async function readTranscript(file: File): Promise<ReadResult> {
  if (file.size > MAX_TRANSCRIPT_CHARS * 4) return { ok: false, error: tooLong(file.name) };
  let raw: string;
  try {
    raw = await file.text();
  } catch {
    return { ok: false, error: `Couldn't read "${file.name}".` };
  }
  return parseTranscript(file.name, raw);
}

export function parseTranscript(name: string, raw: string): ReadResult {
  if (raw.slice(0, 2000).includes('\0')) return { ok: false, error: `"${name}" isn't a text file. Attach a .txt, .json, .vtt or .srt transcript.` };
  const text = (fromJson(raw) ?? fromCaptions(raw) ?? raw).replace(/\r\n?/g, '\n').trim();
  if (!text) return { ok: false, error: `"${name}" is empty.` };
  if (text.length > MAX_TRANSCRIPT_CHARS) return { ok: false, error: tooLong(name) };
  return { ok: true, transcript: { name, text } };
}

const tooLong = (name: string) =>
  `"${name}" is too long for the copilot (over ${MAX_TRANSCRIPT_CHARS.toLocaleString('en-US')} characters). Attach one call, or trim it.`;

/** Turns in JSON, as "Speaker: text" lines; null if it isn't a JSON transcript. */
function fromJson(raw: string): string | null {
  const t = raw.trim();
  if (!t.startsWith('[') && !t.startsWith('{')) return null;
  let data: unknown;
  try {
    data = JSON.parse(t);
  } catch {
    return null;
  }
  const obj = data as Record<string, unknown>;
  const turns = Array.isArray(data) ? data : (['messages', 'turns', 'transcript', 'conversation'].map((k) => obj?.[k]).find(Array.isArray) as unknown[] | undefined);
  if (!turns) return null;
  const lines = turns.flatMap((turn) => {
    if (!turn || typeof turn !== 'object') return [];
    const r = turn as Record<string, unknown>;
    const who = [r.speaker, r.role, r.name, r.from].find((v) => typeof v === 'string') as string | undefined;
    const said = [r.content, r.text, r.message, r.utterance].find((v) => typeof v === 'string') as string | undefined;
    return said?.trim() ? [`${who ? speakerLabel(who) : 'Unknown'}: ${said.trim()}`] : [];
  });
  return lines.length ? lines.join('\n') : null;
}

/** Common role names, as a person would write them in a transcript. */
function speakerLabel(who: string): string {
  const w = who.trim().toLowerCase();
  if (['assistant', 'agent', 'bot', 'ai'].includes(w)) return 'Agent';
  if (['user', 'caller', 'customer', 'human', 'patient'].includes(w)) return 'Caller';
  return who.trim();
}

/** WebVTT or SRT captions without their timing; null if it isn't captions. */
function fromCaptions(raw: string): string | null {
  const timing = /^\s*(\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}\s*-->/m;
  if (!timing.test(raw)) return null;
  return raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => !/^WEBVTT\b/.test(line) && !/^\s*\d+\s*$/.test(line) && !/-->/.test(line) && !/^NOTE\b/.test(line))
    .map((line) => line.replace(/^<v\s+([^>]+)>/, '$1: ').replace(/<\/?[^>]+>/g, '').trim())
    .filter(Boolean)
    .join('\n');
}

/** How a transcript is sent to the model: marked off from the user's own words, as data. */
export function withTranscript(content: string, t: Transcript): string {
  // A closing tag inside the transcript can't end it early.
  const text = t.text.replace(/<\/(transcript)/gi, '</ $1');
  return `${content}\n\n<transcript file="${t.name.replace(/"/g, "'")}">\n${text}\n</transcript>`;
}
