/**
 * Local conversation persistence.
 *
 * One JSON file per conversation under `<globalStorage>/conversations/`.
 * Files are written atomically (temp file + rename) and read defensively:
 * a corrupt or unreadable conversation is skipped, never crashing the chat.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { ConversationMeta, PermissionMode, TranscriptItem } from "../shared/types";
import type { ModelMessage } from "./agent/types";

export const MAX_TITLE_LENGTH = 80;
export const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export interface StoredConversation extends ConversationMeta {
  model?: string;
  reasoningLevel?: string;
  permissionMode?: PermissionMode;
  messages: ModelMessage[];
  items: TranscriptItem[];
}

/** Create an empty conversation with a fresh id and timestamps. */
export function createConversation(workspaceRoot?: string): StoredConversation {
  const now = Date.now();
  return {
    id: randomUUID(),
    title: "New conversation",
    createdAt: now,
    updatedAt: now,
    workspaceRoot: workspaceRoot || undefined,
    messages: [],
    items: [],
  };
}

/** Derive a short conversation title from the first user message. */
export function deriveTitle(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) {
    return "New conversation";
  }
  if (collapsed.length <= MAX_TITLE_LENGTH) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…`;
}

export function toMeta(conversation: StoredConversation): ConversationMeta {
  return {
    id: conversation.id,
    title: conversation.title,
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
    workspaceRoot: conversation.workspaceRoot,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate and normalize a decoded conversation file; `null` when unusable. */
export function parseConversation(raw: unknown): StoredConversation | null {
  if (!isRecord(raw)) {
    return null;
  }
  const id = raw.id;
  if (typeof id !== "string" || !CONVERSATION_ID_PATTERN.test(id)) {
    return null;
  }
  const createdAt = typeof raw.createdAt === "number" ? raw.createdAt : Date.now();
  const updatedAt = typeof raw.updatedAt === "number" ? raw.updatedAt : createdAt;
  const messages = Array.isArray(raw.messages)
    ? raw.messages.filter((item): item is ModelMessage => isRecord(item) && typeof item.role === "string")
    : [];
  const items = Array.isArray(raw.items)
    ? raw.items.filter((item): item is TranscriptItem => isRecord(item) && typeof item.kind === "string")
    : [];
  const permissionMode =
    raw.permissionMode === "read_only" ||
    raw.permissionMode === "workspace_write" ||
    raw.permissionMode === "full_access"
      ? raw.permissionMode
      : undefined;
  return {
    id,
    title:
      typeof raw.title === "string" && raw.title.trim()
        ? raw.title.slice(0, MAX_TITLE_LENGTH)
        : "New conversation",
    createdAt,
    updatedAt,
    workspaceRoot: typeof raw.workspaceRoot === "string" && raw.workspaceRoot ? raw.workspaceRoot : undefined,
    model: typeof raw.model === "string" && raw.model ? raw.model : undefined,
    reasoningLevel:
      typeof raw.reasoningLevel === "string" && raw.reasoningLevel ? raw.reasoningLevel : undefined,
    permissionMode,
    messages,
    items,
  };
}

export class ConversationStore {
  constructor(private readonly directory: string) {}

  private fileFor(id: string): string {
    if (!CONVERSATION_ID_PATTERN.test(id)) {
      throw new Error(`Invalid conversation id: ${id}`);
    }
    return path.join(this.directory, `${id}.json`);
  }

  async ensureDirectory(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
  }

  /**
   * List conversations for one workspace folder, newest first.
   * `null` selects conversations that have no workspace folder.
   */
  async list(workspaceRoot: string | null): Promise<ConversationMeta[]> {
    let entries: string[];
    try {
      entries = await readdir(this.directory);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return [];
      }
      throw error;
    }
    const result: ConversationMeta[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) {
        continue;
      }
      const id = entry.slice(0, -".json".length);
      if (!CONVERSATION_ID_PATTERN.test(id)) {
        continue;
      }
      try {
        const raw = await readFile(path.join(this.directory, entry), "utf8");
        const parsed = parseConversation(JSON.parse(raw));
        if (!parsed) {
          continue;
        }
        if ((parsed.workspaceRoot ?? null) !== workspaceRoot) {
          continue;
        }
        result.push(toMeta(parsed));
      } catch {
        // A corrupt or unreadable file must not hide the rest of the history.
      }
    }
    result.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
    return result;
  }

  async load(id: string): Promise<StoredConversation | null> {
    const file = this.fileFor(id);
    try {
      const raw = await readFile(file, "utf8");
      return parseConversation(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async save(conversation: StoredConversation): Promise<void> {
    await this.ensureDirectory();
    const file = this.fileFor(conversation.id);
    const payload = `${JSON.stringify(conversation, null, 2)}\n`;
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, payload, "utf8");
    try {
      await rename(temporary, file);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async delete(id: string): Promise<void> {
    await rm(this.fileFor(id), { force: true });
  }
}
