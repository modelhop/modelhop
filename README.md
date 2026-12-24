# ModelHop

Multi-account LLM proxy with automatic rate-limit rotation and pluggable layers.

```
Claude Code → ModelHop (:4080) → [layers] → api.anthropic.com
```

## Features

- **Multi-account rotation** — hop between accounts on rate limits
- **Ordered preference** — always tries account 1 first, falls back in order
- **Rate limit tracking** — knows when each account resets
- **Auto token refresh** — refreshes expired OAuth tokens via macOS Keychain
- **Pluggable layers** — chain middleware like [Headroom](https://github.com/headroomlabs-ai/headroom) for context compression
- **Zero dependencies** — Node.js stdlib only, single file
- **SSE streaming** — transparent passthrough for streaming responses

## Quick start

```bash
# Start the proxy
node index.js

# Use Claude Code through ModelHop
ANTHROPIC_BASE_URL=http://127.0.0.1:4080 claude
```

## Configuration

`config.json`:

```json
{
  "port": 4080,
  "target": "https://api.anthropic.com",
  "layers": [
    {
      "name": "headroom",
      "url": "http://127.0.0.1:8787",
      "enabled": false
    }
  ]
}
```

ModelHop sends each request to the first enabled layer, or straight to `target` when no layer is enabled. Each layer has to be set up to forward to the next one itself.

Apply changes without a restart (a new `port` does need one):

```bash
kill -HUP $(lsof -ti tcp:4080 -sTCP:LISTEN)
```

Keep `-sTCP:LISTEN`. Without it, `lsof` also lists connected Claude Code sessions, and `SIGHUP` ends them.

## Development

```bash
npm test
```

The tests run the proxy against local stand-ins for the API, the OAuth server and the Keychain, so they need neither macOS nor real accounts.

## Documentation

Full docs at [modelhop.dev](https://modelhop.dev) (coming soon).

## Requirements

- Node.js >= 18
- macOS (Keychain for credential storage)
- [ccs](https://github.com/marktopper/claude-code-switcher) for account management

## License

MIT
