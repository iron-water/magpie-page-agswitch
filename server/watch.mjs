// Watches what the desktop app itself recorded about a quota refusal.
//
// The signal is an error the app already wrote down, never a quota query: a
// SYSTEM_MESSAGE or ERROR_MESSAGE whose text is a 429 / RESOURCE_EXHAUSTED
// refusal. Things that only look similar — 503 "No capacity available", an
// unexpected EOF, a TLS timeout, a reset connection — are ignored on purpose:
// rotating accounts on one of those would be worse than not rotating at all.

import fs from "node:fs";
import path from "node:path";

const STRONG_QUOTA = [
  /\bRESOURCE_EXHAUSTED\b/,
  /Resource has been exhausted/i,
  /\bcode 429\b/,
  /\b429 Too Many Requests\b/i,
];
const WEAK_QUOTA = [
  /\bquota\b[^.]{0,48}\b(?:exhaust\w*|exceed\w*|insufficient|reached)\b/i,
  /\b(?:exhaust\w*|exceed\w*)\b[^.]{0,48}\bquota\b/i,
];
const NOT_QUOTA = [
  /No capacity available/i,
  /\bUNAVAILABLE\b/,
  /\bstream reading error\b/i,
  /TLS handshake timeout/i,
  /forcibly closed by the remote host/i,
];

/** True only for a text that names a quota refusal. */
export function isQuotaError(text) {
  const said = String(text ?? "");
  if (!said) return false;
  if (STRONG_QUOTA.some((pattern) => pattern.test(said))) return true;
  if (NOT_QUOTA.some((pattern) => pattern.test(said))) return false;
  return WEAK_QUOTA.some((pattern) => pattern.test(said));
}

/**
 * Reads one transcript record. Returns null for anything that is not a quota
 * refusal the app wrote down, so a caller can only act on a real one.
 */
export function readQuotaEvent(record) {
  if (!record || typeof record !== "object") return null;
  const type = String(record.type ?? "");
  let text = "";
  if (type === "SYSTEM_MESSAGE") text = String(record.content ?? "");
  else if (type === "ERROR_MESSAGE") text = String(record.error ?? "");
  else return null;
  if (!isQuotaError(text)) return null;
  const parsed = Date.parse(String(record.created_at ?? ""));
  return {
    type,
    at: Number.isFinite(parsed) ? parsed : 0,
    step: Number.isFinite(Number(record.step_index)) ? Number(record.step_index) : null,
    text: text.replace(/\s+/g, " ").slice(0, 400),
  };
}

const TAIL_BYTES = 1024 * 1024;

/**
 * Tails the desktop app's per-conversation transcripts. Offsets are kept by
 * byte so a poll only reads what was appended since the last one, and the first
 * poll of a file starts at its end: whatever was already written belongs to an
 * account this run knows nothing about.
 */
export class TranscriptTail {
  constructor(root) {
    this.root = root;
    this.offsets = new Map();
    this.started = false;
  }

  files() {
    const found = [];
    let entries = [];
    try {
      entries = fs.readdirSync(this.root, { withFileTypes: true });
    } catch {
      return found;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = path.join(this.root, entry.name, ".system_generated", "logs", "transcript.jsonl");
      try {
        if (fs.statSync(file).isFile()) found.push(file);
      } catch {
        // A conversation without a transcript is normal.
      }
    }
    return found;
  }

  /** Marks everything written so far as already seen. */
  start() {
    for (const file of this.files()) {
      try {
        this.offsets.set(file, fs.statSync(file).size);
      } catch {
        // gone already; picked up next poll
      }
    }
    this.started = true;
  }

  /** Returns the quota refusals appended since the last poll. */
  poll() {
    if (!this.started) this.start();
    const events = [];
    for (const file of this.files()) {
      let size = 0;
      try {
        size = fs.statSync(file).size;
      } catch {
        continue;
      }
      let offset = this.offsets.get(file);
      if (offset === undefined) {
        // A conversation that appeared after start(): read only its tail, and
        // the caller still refuses anything older than its own epoch.
        offset = Math.max(0, size - TAIL_BYTES);
      }
      if (size < offset) offset = 0; // truncated or rewritten
      if (size === offset) {
        this.offsets.set(file, offset);
        continue;
      }
      let chunk = "";
      try {
        const handle = fs.openSync(file, "r");
        try {
          const buffer = Buffer.alloc(size - offset);
          fs.readSync(handle, buffer, 0, buffer.length, offset);
          chunk = buffer.toString("utf8");
        } finally {
          fs.closeSync(handle);
        }
      } catch {
        continue;
      }
      const boundary = chunk.lastIndexOf("\n");
      if (boundary < 0) continue; // half a line; wait for the rest
      const complete = chunk.slice(0, boundary);
      this.offsets.set(file, offset + Buffer.byteLength(complete, "utf8") + 1);
      for (const line of complete.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let record = null;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        const event = readQuotaEvent(record);
        if (event) events.push({ ...event, file });
      }
    }
    return events;
  }
}
