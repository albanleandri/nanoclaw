import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  query as sdkQuery,
  type HookCallback,
  type PreCompactHookInput,
  type SessionStartHookInput,
} from '@anthropic-ai/claude-agent-sdk';

import { clearContainerToolInFlight, setContainerToolInFlight } from '../db/connection.js';
import { TIMEZONE, formatLocalStamp } from '../timezone.js';
import { registerProvider } from './provider-registry.js';
import { normalizeProviderUsage } from './usage.js';
import type {
  AgentProvider,
  AgentQuery,
  McpServerConfig,
  ProviderEvent,
  ProviderOptions,
  QueryInput,
} from './types.js';

function log(msg: string): void {
  console.error(`[claude-provider] ${msg}`);
}

export interface ClaudeSdkRateLimitInfo {
  status?: string;
  resetsAt?: number;
  rateLimitType?: string;
  utilization?: number;
  errorCode?: string;
  overageDisabledReason?: string;
}

/**
 * Translate rejected Claude subscription limits into provider failure classes.
 * Allowed and warning events are telemetry and must not end a healthy turn.
 */
export function classifyClaudeRateLimitEvent(
  info: ClaudeSdkRateLimitInfo | undefined,
): { message: string; classification: 'rate_limit' | 'quota' } | null {
  if (info?.status !== 'rejected') return null;

  const outOfCredits = info.errorCode === 'credits_required' || info.overageDisabledReason === 'out_of_credits';
  const window = info.rateLimitType ? ` [${info.rateLimitType}]` : '';
  let reset = '';
  if (typeof info.resetsAt === 'number' && Number.isFinite(info.resetsAt)) {
    const resetMs = info.resetsAt < 1e12 ? info.resetsAt * 1000 : info.resetsAt;
    reset = ` (resets ${new Date(resetMs).toISOString()})`;
  }

  return {
    message: `${outOfCredits ? 'Out of credits' : 'Rate limit'}${window}${reset}`,
    classification: outOfCredits ? 'quota' : 'rate_limit',
  };
}

// Deferred SDK builtins that either sidestep nanoclaw's own scheduling or
// don't fit our async message-passing model (they're designed for Claude
// Code's interactive UI and would hang here).
//
// - CronCreate / CronDelete / CronList / ScheduleWakeup: we have durable
//   scheduling via `ncl tasks` (D4 removed list/update/cancel/pause/resume;
//   schedule_task survives only as the openai-protocol-loop shim and is
//   excluded from the native MCP surface in mcp-tools/server.ts).
// - AskUserQuestion: SDK returns a placeholder instead of blocking on a
//   real answer — we have mcp__nanoclaw__ask_user_question that persists
//   the question and blocks on the real reply.
// - EnterPlanMode / ExitPlanMode / EnterWorktree / ExitWorktree: Claude
//   Code UI affordances; in a headless container they'd appear stuck.
// - DesignSync / ReportFindings: desktop reporting surfaces with no headless
//   receiver; including their schemas only consumes context.
export const CLAUDE_SDK_DISALLOWED_TOOLS = [
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  'EnterWorktree',
  'ExitWorktree',
  'DesignSync',
  'ReportFindings',
];

// Tool allowlist for NanoClaw agent containers. MCP-tool entries are derived
// at the call site from the registered `mcpServers` map so that any server
// added via `add_mcp_server` (or wired in container.json directly) is
// reachable to the agent — without this, the SDK's allowedTools filter
// silently drops every MCP namespace not listed here.
const TOOL_ALLOWLIST = [
  'Bash',
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'WebSearch',
  'WebFetch',
  'Task',
  // TaskOutput was removed in Claude Code 2.1.277.
  'TaskStop',
  'TeamCreate',
  'TeamDelete',
  'SendMessage',
  'TodoWrite',
  'ToolSearch',
  'Skill',
  'NotebookEdit',
];

export const CLAUDE_FLAG_SETTINGS = { syncClaudeAiSkills: false, syncClaudeAiPlugins: false } as const;

// MCP server names are sanitized by the SDK when forming tool prefixes:
// any character outside [A-Za-z0-9_-] becomes '_'. Mirror that here so our
// allowlist patterns match what the SDK actually exposes.
function mcpAllowPattern(serverName: string): string {
  return `mcp__${serverName.replace(/[^a-zA-Z0-9_-]/g, '_')}__*`;
}

interface SDKUserMessage {
  type: 'user';
  message: { role: 'user'; content: string };
  parent_tool_use_id: null;
  session_id: string;
}

interface QueuedSDKUserMessage {
  message: SDKUserMessage;
  onTurnResult?: () => void;
}

/**
 * Push-based async iterable for streaming user messages to the Claude SDK.
 */
class MessageStream {
  private queue: QueuedSDKUserMessage[] = [];
  private waiting: (() => void) | null = null;
  private done = false;

  constructor(private readonly onDequeuedInput?: (onTurnResult: (() => void) | undefined) => void) {}

  push(text: string, onTurnResult?: () => void): void {
    this.queue.push({
      message: {
        type: 'user',
        message: { role: 'user', content: text },
        parent_tool_use_id: null,
        session_id: '',
      },
      onTurnResult,
    });
    this.waiting?.();
  }

  end(): void {
    this.done = true;
    this.waiting?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    while (true) {
      while (this.queue.length > 0) {
        const item = this.queue.shift()!;
        // Preserve one acknowledgement slot per input, including internal
        // retry prompts that intentionally have no completion callback.
        this.onDequeuedInput?.(item.onTurnResult);
        yield item.message;
      }
      if (this.done) return;
      await new Promise<void>((r) => {
        this.waiting = r;
      });
      this.waiting = null;
    }
  }
}

// ── Transcript archiving (PreCompact hook) ──

interface ParsedMessage {
  role: 'user' | 'assistant';
  content: string;
}

function parseTranscript(content: string): ParsedMessage[] {
  const messages: ParsedMessage[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.type === 'user' && entry.message?.content) {
        const text =
          typeof entry.message.content === 'string'
            ? entry.message.content
            : entry.message.content.map((c: { text?: string }) => c.text || '').join('');
        if (text) messages.push({ role: 'user', content: text });
      } else if (entry.type === 'assistant' && entry.message?.content) {
        const textParts = entry.message.content
          .filter((c: { type: string }) => c.type === 'text')
          .map((c: { text: string }) => c.text);
        const text = textParts.join('');
        if (text) messages.push({ role: 'assistant', content: text });
      }
    } catch {
      /* skip unparseable lines */
    }
  }
  return messages;
}

function formatTranscriptMarkdown(messages: ParsedMessage[], title?: string | null, assistantName?: string): string {
  const now = new Date();
  const dateStr = now.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
  const lines = [`# ${title || 'Conversation'}`, '', `Archived: ${dateStr}`, '', '---', ''];
  for (const msg of messages) {
    const sender = msg.role === 'user' ? 'User' : assistantName || 'Assistant';
    const content = msg.content.length > 2000 ? msg.content.slice(0, 2000) + '...' : msg.content;
    lines.push(`**${sender}**: ${content}`, '');
  }
  return lines.join('\n');
}

/**
 * PreToolUse hook: record the current tool + its declared timeout so the host
 * sweep can widen its stuck tolerance while Bash is running a long-declared
 * script. Defense-in-depth: if CLAUDE_SDK_DISALLOWED_TOOLS slips through somehow,
 * block the call here instead of letting the agent hang.
 */
const preToolUseHook: HookCallback = async (input) => {
  const i = input as { tool_name?: string; tool_input?: Record<string, unknown> };
  const toolName = i.tool_name ?? '';
  if (CLAUDE_SDK_DISALLOWED_TOOLS.includes(toolName)) {
    return {
      decision: 'block',
      stopReason: `Tool '${toolName}' is not available in this environment — use the nanoclaw equivalent.`,
    } as unknown as ReturnType<HookCallback>;
  }
  // Bash exposes its timeout via the tool_input.timeout field (ms). Any other
  // tool: no declared timeout.
  const declaredTimeoutMs =
    toolName === 'Bash' && typeof i.tool_input?.timeout === 'number' ? (i.tool_input.timeout as number) : null;
  try {
    setContainerToolInFlight(toolName, declaredTimeoutMs);
  } catch (err) {
    log(`PreToolUse: failed to record container_state: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { continue: true };
};

/** Clear in-flight tool on PostToolUse / PostToolUseFailure. */
const postToolUseHook: HookCallback = async () => {
  try {
    clearContainerToolInFlight();
  } catch (err) {
    log(`PostToolUse: failed to clear container_state: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { continue: true };
};

/**
 * Read a Claude transcript .jsonl, render a markdown summary, and drop it into
 * the agent's `conversations/` folder so context survives a compaction or a
 * session rotation. Best-effort: returns false (and logs) on any failure.
 */
function archiveTranscriptFile(
  transcriptPath: string | undefined,
  sessionId: string | undefined,
  assistantName?: string,
): boolean {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    log('No transcript found for archiving');
    return false;
  }

  try {
    const content = fs.readFileSync(transcriptPath, 'utf-8');
    const messages = parseTranscript(content);
    if (messages.length === 0) return false;

    // Try to get summary from sessions index
    let summary: string | undefined;
    const indexPath = path.join(path.dirname(transcriptPath), 'sessions-index.json');
    if (fs.existsSync(indexPath)) {
      try {
        const index = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
        summary = index.entries?.find(
          (e: { sessionId: string; summary?: string }) => e.sessionId === sessionId,
        )?.summary;
      } catch {
        /* ignore */
      }
    }

    const name = summary
      ? summary
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 50)
      : `conversation-${new Date().getHours().toString().padStart(2, '0')}${new Date().getMinutes().toString().padStart(2, '0')}`;

    const conversationsDir = process.env.NANOCLAW_CONVERSATIONS_DIR || '/workspace/agent/conversations';
    fs.mkdirSync(conversationsDir, { recursive: true });
    const filename = `${formatLocalStamp(new Date(), TIMEZONE).slice(0, 10)}-${name}.md`;
    fs.writeFileSync(path.join(conversationsDir, filename), formatTranscriptMarkdown(messages, summary, assistantName));
    log(`Archived conversation to ${filename}`);
    return true;
  } catch (err) {
    log(`Failed to archive transcript: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

function createPreCompactHook(assistantName?: string): HookCallback {
  return async (input) => {
    const preCompact = input as PreCompactHookInput;
    archiveTranscriptFile(preCompact.transcript_path, preCompact.session_id, assistantName);
    return {};
  };
}

export function createMemorySessionStartHook(render: () => string): HookCallback {
  return async (input) => {
    const sessionStart = input as SessionStartHookInput;
    if (sessionStart.source === 'resume') return {};
    const additionalContext = boundClaudeSessionStartMemory(render());
    if (!additionalContext) return {};
    return {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext,
      },
    };
  };
}

// Claude's SessionStart additionalContext is capped at 10,000 characters.
// Leave headroom for SDK framing and retain a well-formed memory envelope.
export const CLAUDE_SESSION_START_MEMORY_MAX_CHARS = 9_800;

function safePrefix(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  let end = Math.max(0, maxLength);
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

export function boundClaudeSessionStartMemory(
  context: string,
  maxLength = CLAUDE_SESSION_START_MEMORY_MAX_CHARS,
): string {
  if (context.length <= maxLength) return context;

  const notice =
    '[Startup memory truncated to fit the Claude SessionStart hook limit; read the memory files for omitted content.]';
  const closingTag = '</nanoclaw_memory>';
  const openEnd = context.startsWith('<nanoclaw_memory') ? context.indexOf('>') : -1;
  const closingStart = context.lastIndexOf(closingTag);
  const structured = openEnd >= 0 && closingStart > openEnd;
  const prefix = structured ? `${context.slice(0, openEnd + 1)}\n\n` : '';
  const suffix = structured ? `\n\n${closingTag}` : '';
  const bodyStart = structured ? openEnd + 1 : 0;
  const bodyEnd = structured ? closingStart : context.length;
  const separator = '\n\n';
  const bodyBudget = Math.max(0, maxLength - prefix.length - notice.length - separator.length - suffix.length);
  const body = safePrefix(context.slice(bodyStart, bodyEnd).trim(), bodyBudget);
  return `${prefix}${notice}${separator}${body}${suffix}`;
}

/**
 * The SDK's programmatic SessionStart hook is the primary memory boundary,
 * but the headless streaming-query path has not consistently surfaced hook
 * additionalContext on a runner-owned /clear. Put the same freshly rendered
 * envelope in the new session's system append as a delivery backstop.
 *
 * Never append it to a resumed query: the existing Claude session already
 * owns its startup context, and repeated injection would waste context.
 */
export function createClaudeSystemAppend(
  instructions: string | undefined,
  continuation: string | undefined,
  memory: ProviderOptions['memory'],
): string | undefined {
  const memoryContext = !continuation && memory?.enabled ? memory.render() : '';
  const append = [instructions, memoryContext].filter(Boolean).join('\n\n');
  return append || undefined;
}

// ── Continuation rotation (cold-resume guard) ──

/**
 * Resume cost is dominated by transcript size. Past this many bytes a fresh
 * cold container can't reload the .jsonl before the host's 30-min idle ceiling
 * fires, so the session is dropped and started clean. Operator-overridable.
 */
function transcriptRotateBytes(): number {
  return Number(process.env.CLAUDE_TRANSCRIPT_ROTATE_BYTES) || 12 * 1024 * 1024;
}

/**
 * Secondary age trigger, measured from the transcript's first entry. 0 (or a
 * non-positive value) disables the age check; size alone then governs.
 */
function transcriptRotateAgeMs(): number {
  const raw = process.env.CLAUDE_TRANSCRIPT_ROTATE_AGE_DAYS;
  if (raw === undefined || raw.trim() === '') return 14 * 86_400_000;
  const days = Number(raw);
  if (!Number.isFinite(days)) return 14 * 86_400_000;
  // Explicit non-positive override disables the age check; size alone governs.
  return days > 0 ? days * 86_400_000 : Infinity;
}

function claudeProjectsDir(): string {
  const base = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME || os.homedir(), '.claude');
  return path.join(base, 'projects');
}

/**
 * Locate the .jsonl backing a session id. The SDK names project dirs by a
 * mangled cwd; rather than reproduce that convention we scan project dirs for
 * `<sessionId>.jsonl` (session ids are UUIDs, so this is unambiguous).
 */
/** Transcript path, null when absent, or undefined when the lookup itself failed. */
function findTranscriptPath(sessionId: string): string | null | undefined {
  const projects = claudeProjectsDir();
  let dirs: string[];
  try {
    dirs = fs.readdirSync(projects);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined;
  }
  for (const dir of dirs) {
    const candidate = path.join(projects, dir, `${sessionId}.jsonl`);
    try {
      fs.statSync(candidate);
      return candidate;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined;
    }
  }
  return null;
}

/** Epoch-ms of the first transcript entry, or null if unreadable. */
function transcriptStartMs(transcriptPath: string): number | null {
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const firstLine = buf.toString('utf-8', 0, n).split('\n', 1)[0];
      const ts = JSON.parse(firstLine)?.timestamp;
      const ms = ts ? Date.parse(ts) : NaN;
      return Number.isNaN(ms) ? null : ms;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

// ── Provider ──

/**
 * Claude Code auto-compacts context at this window (tokens). Kept here so
 * the generic bootstrap doesn't need to know about Claude-specific env vars.
 *
 * Operator override: set CLAUDE_CODE_AUTO_COMPACT_WINDOW in the host env to
 * raise or lower the threshold without editing source — useful when running
 * with a 1M-context model variant or when emergency-tuning a deployment.
 */
const CLAUDE_CODE_AUTO_COMPACT_WINDOW = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || '165000';

// These CLI notices address a terminal user. Chat users cannot act on them
// directly and must never be invited to paste a credential into the channel.
const OWNER_FIX_HINT =
  "Whoever runs this NanoClaw needs to fix this outside the chat. Please don't send keys or passwords here.";

/** Exact, fixed Claude CLI failure notices that are safe to show in chat. */
const CLAUDE_SDK_FAILURE_NOTICES = new Map([
  ['Not logged in · Please run /login', OWNER_FIX_HINT],
  ['Invalid API key · Fix external API key', OWNER_FIX_HINT],
  ['Invalid auth token · Fix external auth token', OWNER_FIX_HINT],
  ['Credit balance is too low', OWNER_FIX_HINT],
  ['Prompt is too long', 'This conversation got too long. An admin can send /clear to start a new one.'],
]);

/**
 * Stale-session detection. Matches Claude Code's error text when a
 * resumed session can't be found — missing transcript .jsonl, unknown
 * session ID, etc.
 */
const STALE_SESSION_RE = /no conversation found|ENOENT.*\.jsonl|session.*not found/i;

export function translateClaudeSdkMessage(message: Record<string, unknown>): {
  events: ProviderEvent[];
  acknowledgesTurn: boolean;
} {
  const events: ProviderEvent[] = [{ type: 'activity' }];
  if (message.type === 'system' && message.subtype === 'init') {
    events.push({ type: 'init', continuation: String(message.session_id ?? '') });
  } else if (message.type === 'assistant') {
    // The final SDK result contains only the last assistant message. Join all
    // text blocks from this assistant message so wrapped replies composed
    // before a later tool call are visible to the mid-turn delivery door.
    const content = (message as { message?: { content?: Array<{ type?: string; text?: string }> } }).message?.content;
    if (Array.isArray(content)) {
      const text = content
        .filter((block) => block.type === 'text' && block.text)
        .map((block) => block.text)
        .join('');
      if (text) events.push({ type: 'text', text });
    }
  } else if (message.type === 'result') {
    const result = message as { result?: string; is_error?: boolean; errors?: string[]; usage?: unknown };
    const isError = result.is_error === true;
    // An invalid key and similar failures can leave errors[] empty and put a
    // fixed CLI notice in result. Arbitrary result text can contain upstream
    // response bodies, so reuse exact known notices only.
    const candidate = isError && !result.errors?.length ? (result.result?.trim() ?? '') : '';
    const hint = CLAUDE_SDK_FAILURE_NOTICES.get(candidate);
    const resultAsError = hint ? `${candidate}\n${hint}` : undefined;
    events.push({
      type: 'result',
      text: resultAsError ? null : (result.result ?? null),
      isError,
      error: result.errors?.length ? result.errors.join('\n') : resultAsError,
      usage: normalizeProviderUsage(result.usage),
    });
    return { events, acknowledgesTurn: true };
  } else if (message.type === 'system' && message.subtype === 'api_retry') {
    events.push({ type: 'error', message: 'API retry', retryable: true });
  } else if (message.type === 'rate_limit_event') {
    const info = message.rate_limit_info as ClaudeSdkRateLimitInfo | undefined;
    const blocked = classifyClaudeRateLimitEvent(info);
    if (blocked) {
      events.push({
        type: 'error',
        message: blocked.message,
        retryable: false,
        classification: blocked.classification,
      });
    } else if (info?.status === 'allowed_warning') {
      const utilization =
        typeof info.utilization === 'number' && Number.isFinite(info.utilization)
          ? `${Math.round(info.utilization * 100)}%`
          : 'high';
      log(`rate-limit warning: ${info.rateLimitType ?? 'window'} at ${utilization} utilization`);
    }
  } else if (message.type === 'system' && message.subtype === 'compact_boundary') {
    // Boundary metadata is not a provider result and must not surface as turn
    // output. The activity event above still records stream progress.
  } else if (message.type === 'system' && message.subtype === 'task_notification') {
    events.push({ type: 'progress', message: String(message.summary || 'Task notification') });
  }
  return { events, acknowledgesTurn: false };
}

export class ClaudeProvider implements AgentProvider {
  readonly supportsNativeSlashCommands = true;
  readonly textDelivery = 'mid-turn-complete' as const;
  readonly memoryDeliveryMode = 'claude-session-start' as const;

  private assistantName?: string;
  private mcpServers: Record<string, McpServerConfig>;
  private env: Record<string, string | undefined>;
  private additionalDirectories?: string[];
  private model?: string;
  private effort?: string;
  private memory?: ProviderOptions['memory'];
  private sdkQuery: typeof sdkQuery;

  /** `runQuery` is a test seam (like CodexRuntimeDeps); production uses the SDK. */
  constructor(options: ProviderOptions = {}, runQuery: typeof sdkQuery = sdkQuery) {
    this.sdkQuery = runQuery;
    this.assistantName = options.assistantName;
    this.mcpServers = options.mcpServers ?? {};
    this.additionalDirectories = options.additionalDirectories;
    this.model = options.model;
    this.effort = options.effort;
    this.memory = options.memory;
    this.env = {
      ...(options.env ?? {}),
      CLAUDE_CODE_AUTO_COMPACT_WINDOW,
    };
  }

  isSessionInvalid(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    return STALE_SESSION_RE.test(msg);
  }

  maybeRotateContinuation(continuation: string): string | null {
    const transcriptPath = findTranscriptPath(continuation);
    // A failed lookup proves nothing, so preserve the continuation. A missing
    // transcript cannot be resumed and would otherwise consume the next user
    // turn before the provider error clears it.
    if (transcriptPath === undefined) return null;
    if (transcriptPath === null) return 'transcript not found';

    let size: number;
    try {
      size = fs.statSync(transcriptPath).size;
    } catch {
      return null;
    }

    const maxBytes = transcriptRotateBytes();
    const startMs = transcriptStartMs(transcriptPath);
    const ageMs = startMs === null ? 0 : Date.now() - startMs;
    const maxAgeMs = transcriptRotateAgeMs();

    let reason: string | null = null;
    if (size > maxBytes) {
      reason = `transcript ${(size / 1_048_576).toFixed(1)}MB > ${(maxBytes / 1_048_576).toFixed(0)}MB cap`;
    } else if (startMs !== null && ageMs > maxAgeMs) {
      reason = `transcript ${(ageMs / 86_400_000).toFixed(1)}d old > ${(maxAgeMs / 86_400_000).toFixed(0)}d cap`;
    }
    if (!reason) return null;

    // Preserve a readable summary, then move the heavy .jsonl out of the
    // resume path so the SDK starts a fresh session and the disk is reclaimed.
    archiveTranscriptFile(transcriptPath, continuation, this.assistantName);
    try {
      fs.renameSync(transcriptPath, `${transcriptPath}.rotated-${Date.now()}`);
    } catch (err) {
      log(`Failed to move rotated transcript aside: ${err instanceof Error ? err.message : String(err)}`);
    }
    return reason;
  }

  query(input: QueryInput): AgentQuery {
    const followUpAcks: Array<(() => void) | undefined> = [];
    const stream = new MessageStream((ack) => followUpAcks.push(ack));
    stream.push(input.prompt);

    const systemAppend = createClaudeSystemAppend(input.systemContext?.instructions, input.continuation, this.memory);

    const sdkResult = this.sdkQuery({
      prompt: stream,
      options: {
        cwd: input.cwd,
        additionalDirectories: this.additionalDirectories,
        resume: input.continuation,
        pathToClaudeCodeExecutable: '/pnpm/claude',
        // The append (instructions, plus memory on a fresh session) is rebuilt at
        // every container start. Since Claude Code 2.1.267 the default records
        // the prompt on a session's first request and resends that record on
        // every resume, so a resumed agent would keep stale instructions and
        // destinations until compaction. snapshot: false keeps the pre-2.1.267
        // behaviour: render fresh each time (ported from upstream ee0f0adf).
        systemPrompt: systemAppend
          ? { type: 'preset' as const, preset: 'claude_code' as const, append: systemAppend, snapshot: false }
          : undefined,
        allowedTools: [...TOOL_ALLOWLIST, ...Object.keys(this.mcpServers).map(mcpAllowPattern)],
        disallowedTools: CLAUDE_SDK_DISALLOWED_TOOLS,
        env: this.env,
        model: this.model,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        effort: this.effort as any,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        settingSources: ['project', 'user', 'local'],
        // Flag-level settings outrank the group's own settings files. Since
        // 2.1.275 Claude Code syncs the skills and plugins enabled on the
        // signed-in claude.ai account into every session; opt out so an agent
        // gets only the skills NanoClaw mounts, not the operator's own.
        settings: CLAUDE_FLAG_SETTINGS,
        mcpServers: this.mcpServers,
        hooks: {
          PreToolUse: [{ hooks: [preToolUseHook] }],
          PostToolUse: [{ hooks: [postToolUseHook] }],
          PostToolUseFailure: [{ hooks: [postToolUseHook] }],
          PreCompact: [{ hooks: [createPreCompactHook(this.assistantName)] }],
          ...(this.memory?.enabled
            ? { SessionStart: [{ hooks: [createMemorySessionStartHook(this.memory.render)] }] }
            : {}),
        },
      },
    });

    let aborted = false;

    async function* translateEvents(): AsyncGenerator<ProviderEvent> {
      let messageCount = 0;
      for await (const message of sdkResult) {
        if (aborted) return;
        messageCount++;

        const translated = translateClaudeSdkMessage(message as unknown as Record<string, unknown>);
        for (const event of translated.events) yield event;
        if (translated.acknowledgesTurn) followUpAcks.shift()?.();
      }
      log(`Query completed after ${messageCount} SDK messages`);
    }

    return {
      push: (msg, onTurnResult) => stream.push(msg, onTurnResult),
      end: () => stream.end(),
      events: translateEvents(),
      abort: () => {
        aborted = true;
        stream.end();
      },
    };
  }
}

registerProvider('claude', (opts) => new ClaudeProvider(opts));
