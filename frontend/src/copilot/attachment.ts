// Reading a file the user attaches in the copilot chat: a call transcript, or a client's
// guidelines for the agent (an SOP, a script, policies, notes). The copilot works out which
// it is. Any text file is sent as it is; transcripts in other shapes are tidied first: JSON
// lists of turns ([{role, content}], or {messages: [...]}, with speaker/text spellings too)
// become "Speaker: text" lines, and WebVTT/SRT captions lose their timestamps and cue numbers.

export interface Attachment {
  name: string;
  text: string;
}

/** Longest file we send: about 20k tokens, re-sent with every step of a reply. */
export const MAX_ATTACHMENT_CHARS = 80_000;
export const ATTACHMENT_ACCEPT = '.txt,.md,.json,.vtt,.srt,text/plain,text/markdown,application/json';

export type ReadResult = { ok: true; attachment: Attachment } | { ok: false; error: string };

export async function readAttachment(file: File): Promise<ReadResult> {
  if (file.size > MAX_ATTACHMENT_CHARS * 4) return { ok: false, error: tooLong(file.name) };
  let raw: string;
  try {
    raw = await file.text();
  } catch {
    return { ok: false, error: `Couldn't read "${file.name}".` };
  }
  return parseAttachment(file.name, raw);
}

export function parseAttachment(name: string, raw: string): ReadResult {
  if (raw.slice(0, 2000).includes('\0')) return { ok: false, error: `"${name}" isn't a text file. Attach a text file: .txt, .md, .json, .vtt or .srt.` };
  const text = (fromJson(raw) ?? fromCaptions(raw) ?? raw).replace(/\r\n?/g, '\n').trim();
  if (!text) return { ok: false, error: `"${name}" is empty.` };
  if (text.length > MAX_ATTACHMENT_CHARS) return { ok: false, error: tooLong(name) };
  return { ok: true, attachment: { name, text } };
}

const tooLong = (name: string) =>
  `"${name}" is too long for the copilot (over ${MAX_ATTACHMENT_CHARS.toLocaleString('en-US')} characters). Attach one call or document, or trim it.`;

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

/** How an attachment is sent to the model: marked off from the user's own words, as data. */
export function withAttachment(content: string, a: Attachment): string {
  // A closing tag inside the file can't end it early.
  const text = a.text.replace(/<\/(attachment)/gi, '</ $1');
  return `${content}\n\n<attachment file="${a.name.replace(/"/g, "'")}">\n${text}\n</attachment>`;
}
