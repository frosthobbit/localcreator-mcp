# Security boundary

Only connect a trusted, single-user local MCP client. No network listener or client authentication is provided by the bridge. Keep the configuration, executable, profile and SQLite files outside the project and protected by OS permissions. Do not share a profile across users. Start with a clean, isolated account and non-sensitive files.

The project is an exact working-directory check, **not** a read-access jail. Read-only Codex may read other files accessible to the account. Provider traffic, plugins, instructions, MCP tools and host behavior are not bounded by the shell sandbox. Keep independent integrations disabled. Review prompts and model output as untrusted data.

The client can see task identifiers, states and final answers. The provider can receive prompts, context and tool output. The bridge does not approve host requests or provide an approval interface. A pending approval may block progress. Stop and investigate rather than bypassing it. No raw host diagnostics are forwarded.

Do not edit or restore the ledger while in use. Its guarantees require intact local storage. A missing ID is not evidence of non-delivery. A restart loses the owning connection.

Report vulnerabilities privately via **Security → Report a vulnerability** when enabled. If unavailable, request a private reporting channel without posting details. Never publish credentials, full logs, real prompts or screenshots of account data. Rotate exposed credentials immediately.

## Desktop mode

This mode is not read-only when granted send access. Treat a send grant as authority to instruct a live agent with its existing tools and permissions. Give it only to a client you trust to act as you. Use the real source identity and explicit permission for messages. The bridge cannot enforce what a prompt asks the agent to do. Never put state in a shared or agent-writable folder. Keep all clients on one protected local ledger. No cross-machine exclusion is provided.

Desktop history is read locally for correlation, including tool outputs. Only the bound turn’s final text, identifiers and state are intended for the MCP client. A delivery reference is visible in Desktop. The installed helper and its cache must be trusted. Neither package metadata nor process checks are a code-signing guarantee. Requests use the current Desktop account; sign-out or account changes require stopping the client and reviewing grants.
