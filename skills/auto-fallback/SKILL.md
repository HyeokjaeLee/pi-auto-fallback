# Auto Fallback

This extension provides automatic model fallback for the main pi session.

## What it does

When the active model fails (after pi's built-in retry exhausts), this extension automatically switches to the next model in a configured fallback chain. It also switches to a large-context model when the session context fills up, and switches back after compaction.

## Configuration

Add a `fallback` section to your `settings.json`:

```jsonc
// ~/.pi/agent/settings.json
{
  "fallback": {
    "enabled": true,
    "defaultFallback": ["openai/gpt-5.5", "anthropic/claude-opus-4-5"],
    "largeContextModel": "google/gemini-2.5-pro",
    "cooldownMs": 60000
  }
}
```

### Settings reference

| Field | Type | Default | Description |
|---|---|---|---|
| `enabled` | `boolean` | `true` | Enable/disable auto fallback |
| `defaultFallback` | `string[]` | `[]` | Fallback model chain in priority order (`provider/model` format) |
| `largeContextModel` | `string \| false` | `false` | Model to switch to when context fills up. `false` to disable. |
| `cooldownMs` | `number` | `60000` | How long to skip a failed model before trying it again |

### Project-level override

You can override fallback settings per project in `.pi/settings.json`:

```jsonc
// .pi/settings.json
{
  "fallback": {
    "defaultFallback": ["anthropic/claude-sonnet-4-5"]
  }
}
```

## How it works

### Fallback chain

1. Pi's built-in retry handles same-model retries (exponential backoff, default 3 attempts)
2. When all retries fail, this extension receives `auto_retry_end` with `success: false`
3. The extension walks the fallback chain, skipping models in cooldown or already attempted
4. On finding a valid candidate, it calls `pi.setModel()` and sends a follow-up message to continue the task
5. If all models in the chain are exhausted, a notification is shown

### Large context switching

1. When context overflow is detected (error message or usage threshold), the extension switches to the configured large-context model
2. The original model is remembered
3. When context usage drops below 50% (e.g., after compaction), the extension compacts and switches back to the original model

### Auth/quota errors

Errors matching auth failure patterns (401, 403, API key issues, quota exceeded) are detected and trigger immediate fallback without waiting for retries, when detected via error message content.

## Subagent fallback

Subagents (worker, reviewer, etc.) have their own fallback mechanism via `settings.json` → `subagents.agentOverrides.*.fallbackModels`. This extension only handles the **main session**.

## Installation

```bash
pi install git:github.com/HyeokjaeLee/pi-auto-fallback
```
