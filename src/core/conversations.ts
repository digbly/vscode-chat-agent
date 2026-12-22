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

function normalizeContent(value: unknown): ModelMessage["content"] {
  if (typeof value === "string" || value === null) {
    return value ?? "";
  }
  if (!Array.isArray(value)) {
    return "";
  }
  const parts: ModelMessage["content"] & unknown[] = [];
  for (const part of value) {
    if (!isRecord(part)) {
      continue;
    }
    if (part.type === "text" && typeof part.text === "string") {
      (parts as Array<{ type: "text"; text: string }>).push({ type: "text", text: part.text });
    } else if (
      part.type === "image_url" &&
      isRecord(part.image_url) &&
      typeof part.image_url.url === "string"
    ) {
      const detail = part.image_url.detail === "low" || part.image_url.detail === "high"
        ? part.image_url.detail
        : undefined;
      (parts as Array<{ type: "image_url"; image_url: { url: string; detail?: "low" | "high" } }>).push({
        type: "image_url",
        image_url: detail ? { url: part.image_url.url, detail } : { url: part.image_url.url },
      });
    }
  }
  return parts as ModelMessage["content"];
}

function normalizeMessage(raw: unknown): ModelMessage | null {
  if (!isRecord(raw)) {
    return null;
  }
  const role = raw.role;
  if (role !== "system" && role !== "user" && role !== "assistant" && role !== "tool") {
    return null;
  }
  const message: ModelMessage = {
    role,
    content: normalizeContent(raw.content),
  };
  if (role === "tool") {
    if (typeof raw.tool_call_id !== "string" || !raw.tool_call_id) {
      return null;
    }
    message.tool_call_id = raw.tool_call_id;
  }
  if (role === "assistant") {
    if (typeof raw.reasoning === "string" && raw.reasoning) {
      message.reasoning = raw.reasoning;
    }
    if (Array.isArray(raw.tool_calls)) {
      const calls: NonNullable<ModelMessage["tool_calls"]> = [];
      for (const call of raw.tool_calls) {
        if (
          !isRecord(call) ||
          typeof call.id !== "string" ||
          !call.id ||
          !isRecord(call.function) ||
          typeof call.function.name !== "string" ||
          !call.function.name ||
          typeof call.function.arguments !== "string"
        ) {
          continue;
        }
        calls.push({
          id: call.id,
          type: "function",
          function: { name: call.function.name, arguments: call.function.arguments },
        });
      }
      if (calls.length > 0) {
        message.tool_calls = calls;
      }
    }
  }
  return message;
}

/**
 * Keep only messages that form a valid chat history: assistant tool calls must
 * be answered by the immediately following tool replies, and orphan tool
 * replies are dropped. A corrupt transcript can then never break `runAgent`.
 */
function sanitizeMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  const output: ModelMessage[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role === "tool") {
      // Orphan tool reply (kept tool replies are emitted with their call).
      continue;
    }
    if (message.role === "assistant" && message.tool_calls && message.tool_calls.length > 0) {
      const replies: ModelMessage[] = [];
      let lookahead = index + 1;
      while (lookahead < messages.length && messages[lookahead]!.role === "tool") {
        replies.push(messages[lookahead]!);
        lookahead += 1;
      }
      const replyById = new Map<string, ModelMessage>();
      for (const reply of replies) {
        if (reply.tool_call_id) {
          replyById.set(reply.tool_call_id, reply);
        }
      }
      const keptCalls = message.tool_calls.filter((call) => replyById.has(call.id));
      const next: ModelMessage = { role: "assistant", content: message.content };
      if (message.reasoning) {
        next.reasoning = message.reasoning;
      }
      if (keptCalls.length > 0) {
        next.tool_calls = keptCalls;
      }
      output.push(next);
      for (const call of keptCalls) {
        const reply = replyById.get(call.id);
        if (reply) {
          output.push(reply);
        }
      }
      index = lookahead - 1;
      continue;
    }
    output.push(message);
  }
  return output;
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
    ? sanitizeMessages(
        raw.messages
          .map(normalizeMessage)
          .filter((item): item is ModelMessage => item !== null),
      )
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
    const candidates = entries.filter((entry) => {
      if (!entry.endsWith(".json")) {
        return false;
      }
      return CONVERSATION_ID_PATTERN.test(entry.slice(0, -".json".length));
    });
    const result: ConversationMeta[] = [];
    // Read in small batches: enough parallelism for many transcripts without
    // opening every file at once.
    const BATCH = 16;
    for (let offset = 0; offset < candidates.length; offset += BATCH) {
      const batch = candidates.slice(offset, offset + BATCH);
      const metas = await Promise.all(
        batch.map(async (entry) => {
          try {
            const raw = await readFile(path.join(this.directory, entry), "utf8");
            const parsed = parseConversation(JSON.parse(raw));
            if (!parsed || (parsed.workspaceRoot ?? null) !== workspaceRoot) {
              return null;
            }
            return toMeta(parsed);
          } catch {
            // A corrupt or unreadable file must not hide the rest of the history.
            return null;
          }
        }),
      );
      for (const meta of metas) {
        if (meta) {
          result.push(meta);
        }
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
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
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
