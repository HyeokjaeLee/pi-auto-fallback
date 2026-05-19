# pi-auto-fallback

Pi extension that provides automatic model fallback for the main session.

## Features

- **Fallback chain**: When pi's built-in retry exhausts, automatically switches to the next model in a configured chain
- **Large context switching**: Switches to a large-context model when context fills up, switches back after compaction
- **Cooldown tracking**: Failed models are skipped for a configurable cooldown period
- **Project-level override**: Different fallback chains per project

## Install

```bash
pi install git:github.com/HyeokjaeLee/pi-auto-fallback
```

## Configure

```jsonc
// ~/.pi/agent/settings.json
{
  "packages": ["git:github.com/HyeokjaeLee/pi-auto-fallback"],
  "fallback": {
    "enabled": true,
    "defaultFallback": ["openai/gpt-5.5", "anthropic/claude-opus-4-5"],
    "largeContextModel": "google/gemini-2.5-pro",
    "cooldownMs": 60000
  }
}
```

See [skills/auto-fallback/SKILL.md](skills/auto-fallback/SKILL.md) for full documentation.

## How it works

| Scenario | pi built-in | This extension |
|---|---|---|
| 429/5xx transient error | Same-model retry (3x backoff) | After retry exhaustion → switch to next model |
| 401/403 auth error | Same-model retry (3x) | After retry exhaustion → switch immediately |
| Context overflow | Compaction | Switch to large-context model → compact → switch back |

Subagent fallback is handled separately by `pi-subagents` via `subagents.agentOverrides.*.fallbackModels` in settings.

## License

MIT
