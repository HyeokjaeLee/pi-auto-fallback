/**
 * pi-auto-fallback
 *
 * Automatic model fallback for the main pi session:
 * 1. When pi's built-in retry exhausts (auto_retry_end success=false),
 *    switches to the next model in the fallback chain.
 * 2. When context exceeds a threshold, switches to a large-context model,
 *    then switches back after compaction.
 *
 * Configuration lives in settings.json under the "fallback" key:
 * {
 *   "fallback": {
 *     "enabled": true,
 *     "defaultFallback": ["openai/gpt-5.5", "anthropic/claude-opus-4-5"],
 *     "largeContextModel": "google/gemini-2.5-pro",
 *     "cooldownMs": 60000
 *   }
 * }
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface FallbackSettings {
  enabled: boolean;
  defaultFallback: string[];
  largeContextModel: string | false;
  cooldownMs: number;
}

interface ModelRef {
  provider: string;
  id: string;
}

interface LargeContextPhase {
  phase: "active";
  originalModel: ModelRef;
  switchedAt: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const IMMEDIATE_FALLBACK_PATTERNS = [
  /\b401\b/,
  /\b402\b/,
  /\b403\b/,
  /auth(?:entication)?\s*(?:failed|error)/i,
  /unauthori[sz]ed/i,
  /forbidden/i,
  /api\s*key/i,
  /invalid\s*key/i,
  /quota/i,
  /billing/i,
  /credit/i,
  /usage\s*limit/i,
];

const CONTEXT_OVERFLOW_PATTERNS = [
  /context\s*(?:length|window|size)/i,
  /maximum\s*context/i,
  /too\s*many\s*tokens/i,
  /token\s*limit/i,
  /context\s*length\s*exceeded/i,
  /max_tokens/i,
  /maximum\s*prompt\s*length/i,
  /input\s*too\s*long/i,
  /request\s*too\s*large/i,
];

const CONTEXT_THRESHOLD_RATIO = 0.92;

// ---------------------------------------------------------------------------
// State (in-memory, survives across turns within a session)
// ---------------------------------------------------------------------------

let currentFallbackIndex = 0;
let attemptedModels = new Set<string>();
let cooldownExpiry = new Map<string, number>();
let largeContextPhase: LargeContextPhase | undefined;
let lastRetryFinalError: string | undefined;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseModelRef(raw: string): ModelRef {
  const idx = raw.indexOf("/");
  if (idx === -1) return { provider: raw, id: raw };
  return { provider: raw.substring(0, idx), id: raw.substring(idx + 1) };
}

function modelKey(m: ModelRef): string {
  return `${m.provider}/${m.id}`;
}

function isImmediateFallback(errorMessage: string): boolean {
  return IMMEDIATE_FALLBACK_PATTERNS.some((p) => p.test(errorMessage));
}

function isContextOverflow(errorMessage: string): boolean {
  return CONTEXT_OVERFLOW_PATTERNS.some((p) => p.test(errorMessage));
}

function isInCooldown(key: string): boolean {
  const expiry = cooldownExpiry.get(key);
  if (!expiry) return false;
  if (Date.now() < expiry) return true;
  cooldownExpiry.delete(key);
  return false;
}

function setCooldown(key: string, durationMs: number): void {
  const now = Date.now();
  const newExpiry = now + durationMs;
  const current = cooldownExpiry.get(key);
  if (!current || newExpiry > current) {
    cooldownExpiry.set(key, newExpiry);
  }
}

function clearState(): void {
  currentFallbackIndex = 0;
  attemptedModels.clear();
  cooldownExpiry.clear();
  largeContextPhase = undefined;
  lastRetryFinalError = undefined;
}

function resolveModel(
  ref: ModelRef,
  ctx: { modelRegistry: { find: (provider: string, id: string) => unknown } },
): unknown | undefined {
  return ctx.modelRegistry.find(ref.provider, ref.id);
}

// ---------------------------------------------------------------------------
// Main extension
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  // Reset state on new session
  pi.on("session_start", () => {
    clearState();
  });

  pi.on("session_shutdown", () => {
    clearState();
  });

  // -------------------------------------------------------------------------
  // 1. Retry exhaustion → fallback chain
  // -------------------------------------------------------------------------
  pi.on("auto_retry_end" as never, async (event: never, ctx: never) => {
    const e = event as { success: boolean; attempt: number; finalError?: string };
    const c = ctx as {
      modelRegistry: { find: (provider: string, id: string) => unknown; hasConfiguredAuth: (m: unknown) => boolean };
      ui: { notify: (msg: string, level: string) => void };
      sessionManager: { getEntries: () => Array<{ type: string; message?: { provider?: string; model?: string } }> };
    };

    if (e.success) return;

    // Load settings
    const settings = loadSettings();
    if (!settings.enabled || settings.defaultFallback.length === 0) return;

    const failedModelKey = extractCurrentModelKey(c);
    if (failedModelKey) {
      setCooldown(failedModelKey, settings.cooldownMs);
      attemptedModels.add(failedModelKey);
    }

    lastRetryFinalError = e.finalError;
    await tryFallbackChain(settings, c, pi);
  });

  // -------------------------------------------------------------------------
  // 2. Context overflow → large context model switch
  // -------------------------------------------------------------------------
  pi.on(
    "message_end" as never,
    async (event: never, ctx: never) => {
      const e = event as {
        message: {
          role: string;
          stopReason?: string;
          errorMessage?: string;
          usage?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } };
        };
      };
      const c = ctx as {
        model: { contextWindow: number; provider: string; id: string };
        modelRegistry: { find: (provider: string, id: string) => unknown; hasConfiguredAuth: (m: unknown) => boolean };
        ui: { notify: (msg: string, level: string) => void };
        getContextUsage: () => { tokens: number } | undefined;
        compact: (opts: {
          customInstructions?: string;
          onComplete?: (result: unknown) => void;
          onError?: (error: Error) => void;
        }) => void;
      };

      if (e.message.role !== "assistant") return;
      if (e.message.stopReason !== "error" || !e.message.errorMessage) return;

      const settings = loadSettings();
      if (!settings.enabled || !settings.largeContextModel) return;

      const errorMsg = e.message.errorMessage;

      // Context overflow detected
      if (isContextOverflow(errorMsg)) {
        await handleLargeContextSwitch(settings, c, pi);
        return;
      }

      // Also check if context is near limit on a normal error
      if (largeContextPhase?.phase !== "active") {
        const usage = c.getContextUsage();
        if (usage && c.model?.contextWindow) {
          const ratio = usage.tokens / c.model.contextWindow;
          if (ratio >= CONTEXT_THRESHOLD_RATIO) {
            await handleLargeContextSwitch(settings, c, pi);
          }
        }
      }
    },
  );

  // -------------------------------------------------------------------------
  // 3. Turn end during large context phase → check for switch-back
  // -------------------------------------------------------------------------
  pi.on("turn_end" as never, async (_event: never, ctx: never) => {
    const c = ctx as {
      model: { provider: string; id: string };
      getContextUsage: () => { tokens: number } | undefined;
      compact: (opts: {
        customInstructions?: string;
        onComplete?: (result: unknown) => void;
        onError?: (error: Error) => void;
      }) => void;
      ui: { notify: (msg: string, level: string) => void };
    };

    if (largeContextPhase?.phase !== "active") return;

    const usage = c.getContextUsage();
    const currentKey = modelKey({ provider: c.model.provider, id: c.model.id });
    const originalKey = modelKey(largeContextPhase.originalModel);

    // If we're back on the original model already, clear phase
    if (currentKey === originalKey) {
      largeContextPhase = undefined;
      return;
    }

    // If context is manageable, compact and switch back
    if (usage && usage.tokens < (c.model?.contextWindow ?? Infinity) * 0.5) {
      c.ui.notify("Compacting and switching back to original model...", "info");
      c.compact({
        customInstructions:
          "Produce a concise summary preserving: the user's original request, key files changed, critical decisions, and current status. Discard verbatim conversation.",
        onComplete: () => {
          const restored = largeContextPhase;
          if (!restored) return;
          pi.setModel(restored.originalModel as never).catch(() => {});
          largeContextPhase = undefined;
          c.ui.notify(
            `Switched back to ${modelKey(restored.originalModel)}`,
            "info",
          );
        },
        onError: () => {
          // Compaction failed, stay on large model
        },
      });
    }
  });
}

// ---------------------------------------------------------------------------
// Fallback chain logic
// ---------------------------------------------------------------------------

async function tryFallbackChain(
  settings: FallbackSettings,
  ctx: {
    modelRegistry: { find: (provider: string, id: string) => unknown; hasConfiguredAuth: (m: unknown) => boolean };
    ui: { notify: (msg: string, level: string) => void };
  },
  pi: ExtensionAPI,
): Promise<void> {
  const chain = settings.defaultFallback.map(parseModelRef);

  for (let i = currentFallbackIndex; i < chain.length; i++) {
    const candidate = chain[i]!;
    const key = modelKey(candidate);

    if (attemptedModels.has(key)) continue;
    if (isInCooldown(key)) continue;

    const model = resolveModel(candidate, ctx);
    if (!model) {
      continue;
    }

    if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
      continue;
    }

    currentFallbackIndex = i + 1;
    attemptedModels.add(key);

    ctx.ui.notify(
      `Retries exhausted. Switching to ${key}...`,
      "warning",
    );

    try {
      const success = await (pi.setModel as (m: unknown) => Promise<boolean>)(model);
      if (success) {
        // Send a follow-up to continue the work on the new model
        pi.sendUserMessage(
          "The previous model encountered an error. Please continue the last task.",
          { deliverAs: "followUp" },
        );
        return;
      }
    } catch {
      // Model switch failed, try next
    }
  }

  ctx.ui.notify(
    "All fallback models exhausted. Please switch manually with /model.",
    "error",
  );
}

// ---------------------------------------------------------------------------
// Large context switch
// ---------------------------------------------------------------------------

async function handleLargeContextSwitch(
  settings: FallbackSettings,
  ctx: {
    model: { provider: string; id: string };
    modelRegistry: { find: (provider: string, id: string) => unknown; hasConfiguredAuth: (m: unknown) => boolean };
    ui: { notify: (msg: string, level: string) => void };
  },
  pi: ExtensionAPI,
): Promise<void> {
  if (largeContextPhase?.phase === "active") return;

  if (!settings.largeContextModel) return;

  const largeRef = parseModelRef(settings.largeContextModel);
  const largeKey = modelKey(largeRef);
  const currentKey = modelKey({ provider: ctx.model.provider, id: ctx.model.id });

  // Already on the large model
  if (currentKey === largeKey) return;

  if (isInCooldown(largeKey)) return;

  const model = resolveModel(largeRef, ctx);
  if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) return;

  largeContextPhase = {
    phase: "active",
    originalModel: { provider: ctx.model.provider, id: ctx.model.id },
    switchedAt: Date.now(),
  };

  ctx.ui.notify(
    `Context threshold reached. Switching to ${largeKey}...`,
    "warning",
  );

  try {
    const success = await (pi.setModel as (m: unknown) => Promise<boolean>)(model);
    if (success) {
      pi.sendUserMessage(
        "The previous model ran out of context. Continue the last task from where it left off.",
        { deliverAs: "followUp" },
      );
    } else {
      largeContextPhase = undefined;
    }
  } catch {
    largeContextPhase = undefined;
  }
}

// ---------------------------------------------------------------------------
// Settings loader
// ---------------------------------------------------------------------------

function loadSettings(): FallbackSettings {
  // Read from pi's settings.json via the process environment
  // The extension reads the file directly since ExtensionContext
  // doesn't expose arbitrary settings keys yet.
  try {
    const home = process.env.HOME || process.env.USERPROFILE || "";
    const fs = require("node:fs");
    const path = require("node:path");

    // Try global settings first, then project
    const globalPath = path.join(home, ".pi", "agent", "settings.json");
    const projectPath = path.join(process.cwd(), ".pi", "settings.json");

    let settings: Record<string, unknown> = {};

    if (fs.existsSync(globalPath)) {
      const raw = fs.readFileSync(globalPath, "utf-8");
      settings = JSON.parse(raw);
    }

    // Project overrides global
    if (fs.existsSync(projectPath)) {
      const raw = fs.readFileSync(projectPath, "utf-8");
      const project = JSON.parse(raw);
      settings = { ...settings, ...project };
    }

    const fb = (settings.fallback ?? {}) as Record<string, unknown>;

    return {
      enabled: (fb.enabled as boolean) ?? true,
      defaultFallback: (fb.defaultFallback as string[]) ?? [],
      largeContextModel: (fb.largeContextModel as string | false) ?? false,
      cooldownMs: (fb.cooldownMs as number) ?? 60000,
    };
  } catch {
    return {
      enabled: true,
      defaultFallback: [],
      largeContextModel: false,
      cooldownMs: 60000,
    };
  }
}

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

function extractCurrentModelKey(ctx: {
  sessionManager: { getEntries: () => Array<{ type: string; message?: { provider?: string; model?: string } }> };
}): string | undefined {
  const entries = ctx.sessionManager.getEntries();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (
      entry.type === "model_change" ||
      (entry.type === "message" && entry.message?.provider && entry.message?.model)
    ) {
      if (entry.message?.provider && entry.message?.model) {
        return `${entry.message.provider}/${entry.message.model}`;
      }
    }
  }
  return undefined;
}
