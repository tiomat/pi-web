import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText, type SystemMessage } from "@earendil-works/pi-ai";
import { estimateTokens, type SessionProjection } from "@earendil-works/pi-coding-agent";
import type { ContextUsage } from "./pi-types";

// What pi's /prompt, /context and /drop commands (the pi fork) answer with, ported from
// pi's core/context-breakdown.ts and core/context-drop.ts. The wrapper computes it from the
// live AgentSession; the page shows `title` and `text` in its command panel.

/** One command's answer: the panel's heading and its preformatted text. */
export interface CommandOutput {
  title: string;
  text: string;
}

export interface ContextSource {
  name: string;
  tokens: number;
}

export interface ContextBreakdown {
  /** Rendered system prompt and its sections. */
  system: { total: number; sections: ContextSource[] };
  /** Tool declarations replayed from the session's system messages. */
  tools: ContextSource[];
  /** Model-visible conversation messages by role. */
  messages: ContextSource[];
  /** Tool results by tool name. */
  toolResults: ContextSource[];
  /** Largest individual messages, biggest first. */
  largest: ContextSource[];
  conversationTotal: number;
}

/** How many recent model-visible messages /drop lists. */
export const DROP_WINDOW_SIZE = 20;

const LARGEST_COUNT = 5;
const PREVIEW_LENGTH = 80;

// ============================================================================
// /prompt
// ============================================================================

/** The named `<section>` tags a system prompt is built from, in prompt order. */
export function promptSectionNames(prompt: string): string[] {
  const names: string[] = [];
  for (const match of prompt.matchAll(/^<([a-z][a-z0-9_-]*)>$/gm)) {
    if (match[1]) names.push(match[1]);
  }
  return names;
}

/**
 * The system prompt, or one named section of it, with the active tools named underneath
 * (`preamble` is the text before the first section tag). Throws on an unknown section.
 */
export function buildPromptOutput(prompt: string, toolNames: readonly string[], section?: string): CommandOutput {
  const sections = promptSectionNames(prompt);
  let text = prompt;
  let title = "System Prompt";
  if (section) {
    if (!/^[a-z][a-z0-9_-]*$/.test(section) || (section !== "preamble" && !sections.includes(section))) {
      throw new Error(`Unknown prompt section: ${section}`);
    }
    title = `System Prompt: ${section}`;
    if (section === "preamble") {
      const firstTag = prompt.search(/^<[a-z][a-z0-9_-]*>$/m);
      text = (firstTag < 0 ? prompt : prompt.slice(0, firstTag)).trimEnd();
    } else {
      text = prompt.match(new RegExp(`<${section}>\\n([\\s\\S]*?)\\n</${section}>`))?.[1] ?? "";
    }
  }
  const meta = [
    sections.length > 0 ? `Sections: preamble, ${sections.join(", ")}` : "Sections: preamble",
    toolNames.length > 0 ? `Tools: ${toolNames.join(", ")}` : "Tools: none",
  ].join("\n");
  return { title, text: `${meta}\n\n${text}` };
}

// ============================================================================
// /context
// ============================================================================

/** Same chars/4 heuristic the compaction code uses for prompt sections. */
function textTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Replay the system messages of a branch: the leading one declares every section and tool,
 * later ones patch sections by name and add/remove tools.
 */
function replaySystem(messages: readonly AgentMessage[]): {
  preamble: string;
  sections: Map<string, string>;
  tools: Map<string, number>;
} {
  const preamble: string[] = [];
  const sections = new Map<string, string>();
  const tools = new Map<string, number>();
  for (const message of messages) {
    if (message.role !== "system") continue;
    const system = message as SystemMessage;
    const content = typeof system.content === "string"
      ? system.content
      : system.content.map((block) => block.text).join("");
    if (content.trim()) preamble.push(content);
    for (const [name, text] of Object.entries(system.sections ?? {})) {
      if (text === null) sections.delete(name);
      else sections.set(name, text);
    }
    for (const tool of system.toolsAdded ?? []) tools.set(tool.name, textTokens(JSON.stringify(tool)));
    for (const tool of system.toolsRemoved ?? []) tools.delete(tool.name);
  }
  return { preamble: preamble.join("\n"), sections, tools };
}

/** Group estimated message tokens by key, keeping insertion order. */
function addTo(groups: Map<string, number>, key: string, tokens: number): void {
  groups.set(key, (groups.get(key) ?? 0) + tokens);
}

function toSources(groups: Map<string, number>): ContextSource[] {
  return [...groups].map(([name, tokens]) => ({ name, tokens }));
}

/** Estimated tokens of the system prompt, tool declarations and conversation by source. */
export function summarizeContext(input: { messages: readonly AgentMessage[]; systemPrompt: string }): ContextBreakdown {
  const { messages, systemPrompt } = input;
  const systemState = replaySystem(messages);
  const sections: ContextSource[] = [];
  if (systemState.preamble.trim()) sections.push({ name: "preamble", tokens: textTokens(systemState.preamble) });
  for (const [name, text] of systemState.sections) sections.push({ name, tokens: textTokens(text) });
  sections.sort((a, b) => b.tokens - a.tokens);

  const byRole = new Map<string, number>();
  const byTool = new Map<string, number>();
  const largest: ContextSource[] = [];
  let conversationTotal = 0;
  for (const message of messages) {
    if (message.role === "system") continue;
    const tokens = estimateTokens(message);
    conversationTotal += tokens;
    addTo(byRole, message.role, tokens);
    if (message.role === "toolResult") addTo(byTool, message.toolName, tokens);
    largest.push({ name: message.role === "toolResult" ? `toolResult ${message.toolName}` : message.role, tokens });
  }
  largest.sort((a, b) => b.tokens - a.tokens);

  return {
    system: { total: textTokens(systemPrompt), sections },
    tools: toSources(systemState.tools).sort((a, b) => b.tokens - a.tokens),
    messages: toSources(byRole),
    toolResults: toSources(byTool).sort((a, b) => b.tokens - a.tokens),
    largest: largest.slice(0, LARGEST_COUNT),
    conversationTotal,
  };
}

/** Soft limits for always-on context: warn in /context, never truncate. */
export interface ContextSizeLimits {
  maxContextFileLines: number;
  maxContextFileBytes: number;
  maxSkillsShare: number;
}

const DEFAULT_SIZE_LIMITS: ContextSizeLimits = {
  maxContextFileLines: 200,
  maxContextFileBytes: 16 * 1024,
  maxSkillsShare: 0.02,
};

export interface ContextWarning {
  /** File path or prompt section the warning is about. */
  source: string;
  message: string;
}

/**
 * Warn about always-on sources that grew past their soft limits: one context file over
 * 200 lines or 16 KB, or the skills catalog over 2% of the context window. Nothing is
 * truncated; the point is to make the cost visible in /context.
 */
export function contextSizeWarnings(input: {
  breakdown: ContextBreakdown;
  contextFiles: ReadonlyArray<{ path: string; content: string }>;
  contextWindow: number;
  limits?: Partial<ContextSizeLimits>;
}): ContextWarning[] {
  const limits = { ...DEFAULT_SIZE_LIMITS, ...input.limits };
  const warnings: ContextWarning[] = [];
  for (const file of input.contextFiles) {
    const lines = file.content.split("\n").length;
    const bytes = new TextEncoder().encode(file.content).length;
    if (lines > limits.maxContextFileLines || bytes > limits.maxContextFileBytes) {
      warnings.push({
        source: file.path,
        message: `${lines.toLocaleString()} lines, ${(bytes / 1024).toFixed(1)} KB; soft limit ${limits.maxContextFileLines} lines / ${(limits.maxContextFileBytes / 1024).toFixed(0)} KB`,
      });
    }
  }
  const skills = input.breakdown.system.sections.find((section) => section.name === "skills")?.tokens ?? 0;
  if (input.contextWindow > 0 && skills > input.contextWindow * limits.maxSkillsShare) {
    warnings.push({
      source: "skills",
      message: `${skills.toLocaleString()} tokens, ${((skills / input.contextWindow) * 100).toFixed(1)}% of the window; soft limit ${(limits.maxSkillsShare * 100).toFixed(0)}%`,
    });
  }
  return warnings;
}

/** The composed /context lines: window use first, then every estimated source. */
export function buildContextOutput(
  usage: ContextUsage | undefined,
  breakdown: ContextBreakdown,
  contextFiles: ReadonlyArray<{ path: string; content: string }> = [],
): CommandOutput {
  const row = (label: string, tokens: number, indent = 0): string =>
    `${" ".repeat(indent)}${label} ${tokens.toLocaleString()}\n`;
  let text = "Context\n\n";
  if (usage && usage.tokens !== null) {
    const percent = usage.percent === null ? "?" : `${usage.percent.toFixed(1)}%`;
    text += `Used: ${usage.tokens.toLocaleString()} / ${usage.contextWindow.toLocaleString()} (${percent})\n`;
    text += `Free: ${Math.max(0, usage.contextWindow - usage.tokens).toLocaleString()}\n`;
  } else {
    text += "Used: unknown until the next model response\n";
  }
  const warnings = contextSizeWarnings({
    breakdown,
    contextFiles,
    contextWindow: usage?.contextWindow ?? 0,
  });
  if (warnings.length > 0) {
    text += "\nSize warnings\n";
    for (const warning of warnings) text += `! ${warning.source} ${warning.message}\n`;
  }

  text += `\nSystem prompt ${breakdown.system.total.toLocaleString()}\n`;
  for (const section of breakdown.system.sections) text += row(section.name, section.tokens, 2);

  if (breakdown.tools.length > 0) {
    const toolsTotal = breakdown.tools.reduce((sum, tool) => sum + tool.tokens, 0);
    text += `\nTool declarations ${toolsTotal.toLocaleString()}\n`;
    for (const tool of breakdown.tools) text += row(tool.name, tool.tokens, 2);
  }

  text += `\nConversation ${breakdown.conversationTotal.toLocaleString()}\n`;
  for (const group of breakdown.messages) text += row(group.name, group.tokens, 2);

  if (breakdown.toolResults.length > 0) {
    text += "\nTool results by tool\n";
    for (const group of breakdown.toolResults) text += row(group.name, group.tokens, 2);
  }

  if (breakdown.largest.length > 0) {
    text += "\nLargest messages\n";
    for (const entry of breakdown.largest) {
      text += `${entry.tokens.toLocaleString().padStart(7)}  ${entry.name}\n`;
    }
  }
  return { title: "Context", text: text.trimEnd() };
}

// ============================================================================
// /drop
// ============================================================================

/** One message /drop can select, tied to the session entry that a context edit targets. */
export interface DropCandidate {
  entryId: string;
  /** 1-based position in the window; `/drop <index>` selects it. */
  index: number;
  /** Role label, with the tool name for tool results. */
  role: string;
  /** Estimated tokens the message contributes to model context. */
  tokens: number;
  /** Single-line preview of the message content. */
  preview: string;
}

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length === 0) return "(empty)";
  return line.length > PREVIEW_LENGTH ? `${line.slice(0, PREVIEW_LENGTH - 1)}…` : line;
}

function previewText(message: AgentMessage): string {
  switch (message.role) {
    case "system":
    case "user":
    case "custom":
    case "toolResult":
      return contentText(message.content, " ");
    case "assistant": {
      const text = contentText(message.content, " ");
      if (text.length > 0) return text;
      const toolCall = message.content.find((block) => block.type === "toolCall");
      return toolCall ? `[tool call: ${toolCall.name}]` : "[assistant message]";
    }
    case "bashExecution":
      return `$ ${message.command}`;
    case "branchSummary":
    case "compactionSummary":
      return message.summary;
  }
}

/**
 * The last `windowSize` model-visible messages of the live projection, oldest first with
 * 1-based indexes. Each carries its source entry id: that is what a context edit omits.
 * System messages are never listed because they cannot be dropped.
 */
export function listDropCandidates(projection: SessionProjection, windowSize = DROP_WINDOW_SIZE): DropCandidate[] {
  const visible: Array<{ entryId: string; message: AgentMessage }> = [];
  for (const entry of projection.entries) {
    for (const message of entry.messages) {
      if (message.role === "system") continue;
      visible.push({ entryId: entry.sourceEntry.id, message });
    }
  }
  return visible.slice(-windowSize).map(({ entryId, message }, offset) => ({
    entryId,
    index: offset + 1,
    role: message.role === "toolResult" ? `toolResult ${message.toolName}` : message.role,
    tokens: estimateTokens(message),
    preview: oneLine(previewText(message)),
  }));
}

/** Parse a 1-based index from `/drop <index>` into a 0-based offset in the window. */
export function parseDropIndex(argument: string, count: number): number | undefined {
  const trimmed = argument.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const index = Number(trimmed);
  if (!Number.isSafeInteger(index) || index < 1 || index > count) return undefined;
  return index - 1;
}

/** Resolve `/drop <index>` against a candidate window, or undefined when the index is invalid. */
export function selectDropCandidate(candidates: readonly DropCandidate[], argument: string): DropCandidate | undefined {
  const offset = parseDropIndex(argument, candidates.length);
  return offset === undefined ? undefined : candidates[offset];
}

/** The list `/drop` shows, or the line saying there is nothing to drop. */
export function buildDropListOutput(candidates: readonly DropCandidate[]): CommandOutput {
  if (candidates.length === 0) return { title: "Drop a message", text: "No model-visible messages to drop." };
  let text = "Drop a message\n\n";
  for (const candidate of candidates) {
    text += `${String(candidate.index).padStart(2)}  ${candidate.role}  ${candidate.tokens.toLocaleString()} tokens  ${candidate.preview}\n`;
  }
  text += "\nRun /drop <index> to remove one message from future model context. The raw entry stays in the session file and exports.";
  return { title: "Drop a message", text };
}

/** What `/drop <index>` answers once the edit is written. */
export function buildDropResultOutput(candidate: DropCandidate): CommandOutput {
  return {
    title: "Dropped",
    text: `${candidate.index} ${candidate.role} ${candidate.tokens.toLocaleString()} tokens  ${candidate.preview}\n\nRemoved from future model context; the raw entry stays in the session file and exports.`,
  };
}

// ============================================================================
// /clear
// ============================================================================

/** What `/clear` answers: no summary, the raw history stays in the session file. */
export function buildClearOutput(hiddenMessages: number): CommandOutput {
  return {
    title: "Context cleared",
    text: `${hiddenMessages.toLocaleString()} messages are no longer sent to the model. The session file keeps them and the session tree can return to them.`,
  };
}
