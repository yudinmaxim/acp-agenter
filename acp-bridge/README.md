# acp-agenter ACP bridge

Stdio ACP bridge for Zed. It connects to the WebSocket ACP endpoint on exp acp-agenter `20129`. Reads router connection settings from:

```text
~/.config/acp-agenter/acp-bridge.json
```

Example:

```json
{
  "url": "ws://127.0.0.1:20129/api/acp/ws"
}
```

Override config URL for one run:

```bash
acp-agenter-acp-bridge --url ws://127.0.0.1:20129/api/acp/ws
```

Build:

```bash
dart format bin/acp_bridge.dart
dart analyze
dart compile exe bin/acp_bridge.dart -o dist/acp-agenter-acp-bridge
```
