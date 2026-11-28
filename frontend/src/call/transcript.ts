// The call transcript: alternating lines from the caller ("user") and the agent ("bot").
// Pure functions, so the merging rules are easy to test.

import { fileSlug } from '../model/export';

export interface Line {
  role: 'user' | 'bot';
  /** What's been said for certain. */
  text: string;
  /** Speech recognition's current guess at what's being said now; replaced as it improves. */
  interim?: string;
}

const join = (a: string, b: string) => (a ? `${a} ${b.trim()}` : b.trim());

/**
 * What the caller said. Interim guesses replace each other until the final text
 * arrives; consecutive final pieces join into one line until the agent speaks.
 */
export function addUserSpeech(lines: Line[], text: string, final: boolean): Line[] {
  if (!text.trim()) return lines;
  const last = lines[lines.length - 1];
  const current: Line = last?.role === 'user' ? last : { role: 'user', text: '' };
  const next: Line = final ? { role: 'user', text: join(current.text, text) } : { ...current, interim: text.trim() };
  return current === last ? [...lines.slice(0, -1), next] : [...lines, next];
}

/** What the agent said: sentences join into one line until the caller speaks. */
export function addBotSpeech(lines: Line[], text: string): Line[] {
  if (!text.trim()) return lines;
  const last = lines[lines.length - 1];
  if (last?.role === 'bot') return [...lines.slice(0, -1), { role: 'bot', text: join(last.text, text) }];
  return [...lines, { role: 'bot', text: text.trim() }];
}

/**
 * The transcript as plain text, one "Agent: …" or "Caller: …" line per turn: the format
 * the copilot reads back when the file is attached in its chat (copilot/transcript.ts).
 * Speech recognition's unfinished guesses are left out.
 */
export function formatTranscript(lines: Line[]): string {
  return lines
    .filter((l) => l.text.trim())
    .map((l) => `${l.role === 'user' ? 'Caller' : 'Agent'}: ${l.text.trim()}`)
    .join('\n');
}

/** File name for a call's transcript: "<agent>_call_2026-11-28_1405.txt" (local time). */
export function transcriptFileName(agentName: string | null, startedAt: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const d = startedAt;
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  return `${fileSlug(agentName ?? '')}_call_${stamp}.txt`;
}
