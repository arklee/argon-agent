# Privacy Policy

Argon runs locally on your machine (or user-configured SSH/WSL environments) and does not collect telemetry, analytics, or personal data for the project maintainers.

## Local Storage

- Configuration, authentication credentials, and session history are stored locally in `$ARGON_HOME` (default `~/.argon`).
- Desktop application preferences (such as window state, update settings, and connection selections) are stored locally in the Electron `userData` directory.

## Network Requests

Argon does not send data to maintainer-operated servers. Outbound network connections are made only to:

- AI model providers and MCP servers explicitly configured by the user.
- Package registries or download mirrors when the user installs plugins, extensions, or bundled tools.
- The user-selected release update and remote runtime download source (GitHub Releases or Tencent CNB).
