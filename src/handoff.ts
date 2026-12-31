export const DEFAULT_JOIN_HANDOFFS = 5;
export const MAX_JOIN_HANDOFFS = 50;
export const MAX_HANDOFF_TITLE_LENGTH = 200;
export const MAX_HANDOFF_ARTIFACTS = 20;
export const MAX_HANDOFF_ARTIFACT_LENGTH = 512;

/**
 * One file attached to a handoff or evidence item (#455): inline `text` for a
 * small text file, otherwise a digest that `squad blob get` retrieves.
 */
export interface HandoffAttachment {
  name: string;
  media_type: string;
  size: number;
  sha256: string;
  text?: string;
}

export interface HandoffFields {
  title?: string | null;
  artifacts?: readonly string[] | null;
  attachments?: readonly HandoffAttachment[] | null;
}

export interface ParsedHandoff {
  title: string | null;
  artifacts: string[];
  /** Present only when the handoff attached files. */
  attachments?: HandoffAttachment[];
  body: string;
}

export interface HandoffView extends ParsedHandoff {
  id: number;
  ts: string;
  sender: string;
}

const TITLE_PREFIX = "Title: ";
const ARTIFACT_PREFIX = "Artifact: ";
const ATTACHMENT_PREFIX = "Attachment: ";
const ATTACHMENT_KEYS = ["name", "media_type", "size", "sha256", "text"];
// Attachment headers start with a control character (ASCII record separator):
// handoffs written before attachments existed can quote an `Attachment: {…}`
// paragraph literally, and must keep reading as prose after an upgrade or import.
const ATTACHMENT_HEADER = `\u001e${ATTACHMENT_PREFIX}`;
const HEADER_SEPARATOR = "\n\n";

export function hasHandoffFields(fields?: HandoffFields): boolean {
  return fields !== undefined && (fields.title != null || fields.artifacts != null || fields.attachments != null);
}

/** The single line an attachment is recorded as; JSON keeps any inline text on it. */
export function formatAttachment({ name, media_type, size, sha256, text }: HandoffAttachment): string {
  return `${ATTACHMENT_PREFIX}${JSON.stringify({ name, media_type, size, sha256, text })}`;
}

function parseAttachment(line: string): HandoffAttachment | null {
  let value: Partial<HandoffAttachment>;
  try {
    value = JSON.parse(line.slice(ATTACHMENT_PREFIX.length)) as Partial<HandoffAttachment>;
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Object.keys(value).some((key) => !ATTACHMENT_KEYS.includes(key)))
    return null;
  const { name, media_type, size, sha256, text } = value;
  if (typeof name !== "string" || typeof media_type !== "string") return null;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return null;
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  if (text !== undefined && typeof text !== "string") return null;
  return value as HandoffAttachment;
}

function normalizeSingleLine(raw: string, label: string, maxLength: number): string {
  const value = raw.trim();
  if (!value) throw new Error(`${label} must not be empty`);
  if (/[\r\n]/.test(value)) throw new Error(`${label} must be a single line`);
  if (value.length > maxLength)
    throw new Error(`${label} must be at most ${maxLength} characters`);
  return value;
}

function parseHeaderBlock(raw: string): ParsedHandoff | null {
  const sep = raw.indexOf(HEADER_SEPARATOR);
  if (sep <= 0) return null;
  const lines = raw.slice(0, sep).split("\n");
  let title: string | null = null;
  const artifacts: string[] = [];
  const attachments: HandoffAttachment[] = [];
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
    if (line.startsWith(ATTACHMENT_HEADER)) {
      const attachment = parseAttachment(line.slice(1));
      if (!attachment) return null;
      attachments.push(attachment);
      continue;
    }
    return null;
  }
  if (title === null && artifacts.length === 0 && attachments.length === 0) return null;
  return {
    title,
    artifacts,
    ...(attachments.length ? { attachments } : {}),
    body: raw.slice(sep + HEADER_SEPARATOR.length),
  };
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
  if (fields.attachments !== undefined && fields.attachments !== null) {
    if (fields.attachments.length > MAX_HANDOFF_ARTIFACTS) {
      throw new Error(`handoff accepts at most ${MAX_HANDOFF_ARTIFACTS} attachments`);
    }
    headers.push(...fields.attachments.map((a) => `\u001e${formatAttachment(a)}`));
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
