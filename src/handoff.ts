export const DEFAULT_JOIN_HANDOFFS = 5;
export const MAX_JOIN_HANDOFFS = 50;
export const MAX_HANDOFF_TITLE_LENGTH = 200;
export const MAX_HANDOFF_ARTIFACTS = 20;
export const MAX_HANDOFF_ARTIFACT_LENGTH = 512;

export interface HandoffFields {
  title?: string | null;
  artifacts?: readonly string[] | null;
}

export interface ParsedHandoff {
  title: string | null;
  artifacts: string[];
  body: string;
}

export interface HandoffView extends ParsedHandoff {
  id: number;
  ts: string;
  sender: string;
}

const TITLE_PREFIX = "Title: ";
const ARTIFACT_PREFIX = "Artifact: ";
const HEADER_SEPARATOR = "\n\n";

export function hasHandoffFields(fields?: HandoffFields): boolean {
  return fields !== undefined && (fields.title != null || fields.artifacts != null);
}

function normalizeSingleLine(raw: string, label: string, maxLength: number): string {
  const value = raw.trim();
  if (!value) throw new Error(`${label} must not be empty`);
  if (/[\r\n]/.test(value)) throw new Error(`${label} must be a single line`);
  if (value.length > maxLength)
    throw new Error(`${label} must be at most ${maxLength} characters`);
  return value;
}

function parseHeaderBlock(raw: string): { title: string | null; artifacts: string[]; body: string } | null {
  const sep = raw.indexOf(HEADER_SEPARATOR);
  if (sep <= 0) return null;
  const lines = raw.slice(0, sep).split("\n");
  let title: string | null = null;
  const artifacts: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.includes("\r")) return null;
    if (i === 0 && line.startsWith(TITLE_PREFIX)) {
      const value = line.slice(TITLE_PREFIX.length);
      if (!value) return null;
      title = value;
      continue;
    }
    if (line.startsWith(ARTIFACT_PREFIX)) {
      const value = line.slice(ARTIFACT_PREFIX.length);
      if (!value) return null;
      artifacts.push(value);
      continue;
    }
    return null;
  }
  if (title === null && artifacts.length === 0) return null;
  return { title, artifacts, body: raw.slice(sep + HEADER_SEPARATOR.length) };
}

export function formatHandoff(body: string, fields: HandoffFields = {}): string {
  const headers: string[] = [];
  if (fields.title !== undefined && fields.title !== null) {
    headers.push(`${TITLE_PREFIX}${normalizeSingleLine(fields.title, "handoff title", MAX_HANDOFF_TITLE_LENGTH)}`);
  }
  if (fields.artifacts !== undefined && fields.artifacts !== null) {
    if (fields.artifacts.length > MAX_HANDOFF_ARTIFACTS) {
      throw new Error(`handoff accepts at most ${MAX_HANDOFF_ARTIFACTS} artifacts`);
    }
    for (const artifact of fields.artifacts) {
      headers.push(
        `${ARTIFACT_PREFIX}${normalizeSingleLine(artifact, "handoff artifact path", MAX_HANDOFF_ARTIFACT_LENGTH)}`,
      );
    }
  }
  if (headers.length > 0) return `${headers.join("\n")}${HEADER_SEPARATOR}${body}`;
  if (body.startsWith(HEADER_SEPARATOR) || parseHeaderBlock(body) !== null) {
    return `${HEADER_SEPARATOR}${body}`;
  }
  return body;
}

export function parseHandoff(stored: string): ParsedHandoff {
  if (stored.startsWith(HEADER_SEPARATOR)) {
    return { title: null, artifacts: [], body: stored.slice(HEADER_SEPARATOR.length) };
  }
  const parsed = parseHeaderBlock(stored);
  return parsed ?? { title: null, artifacts: [], body: stored };
}

/** The text that can address another persona or refer to a review. */
export function messageProse({ kind, body }: { kind: string; body: string }): string {
  if (kind !== "handoff") return body;
  const handoff = parseHandoff(body);
  return handoff.title === null ? handoff.body : `${handoff.title}\n${handoff.body}`;
}
