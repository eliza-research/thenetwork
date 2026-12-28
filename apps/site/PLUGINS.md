# ChatGPT and Claude plugins

The plugins connect to the [MCP server](../../packages/mcp/README.md). Each takes a snapshot of the source skill in `apps/<domain>/SKILL.md`.

| Package | Skills | MCP configuration |
|---|---|---|
| [OpenAI](../../packages/openai-plugin) | ntwrk-party, peon-biz, friends-help | [mcp.json](../../packages/openai-plugin/mcp.json) declares one server at `https://ntwrk.party/mcp/openai`. Each skill declares its own endpoint in `agents/openai.yaml`. |
| [Claude Code](../../packages/claude-plugin) | All four, including slop-date | [.mcp.json](../../packages/claude-plugin/.mcp.json) lists each app's endpoint. The [marketplace](../../.claude-plugin/marketplace.json) points to this package. |

Each endpoint uses `https://ntwrk.party/mcp/<app>`, with `/openai` on the OpenAI surface. The hub omits `/<app>`. The server binds each connection to the app at that path.

The public OpenAI plugin excludes slop.date and dating language. The [generator](build-plugins.ts) removes those references and checks the entire OpenAI package. The standalone slop.date skill still lists its own `/mcp/slop/openai` endpoint. These checks cover ChatGPT plugin packaging. They do not establish Codex support.

## Update snapshots

1. Edit the source skill in its app. Leave the generated copies in the plugin packages alone.
2. Run these commands from the repository root.

```bash
node --import tsx apps/site/build-plugins.ts
node --import tsx apps/site/build-plugins.ts --check
pnpm run test:integration apps/site/test
claude plugin validate --strict packages/claude-plugin
claude plugin validate --strict .
```

3. Increase the version in each affected [OpenAI manifest](../../packages/openai-plugin/plugin.json) or [Claude manifest](../../packages/claude-plugin/.claude-plugin/plugin.json) when a skill changes. Clients import snapshots at submission or installation.

The generator uses [agent entry](../../spec/agentEntry.md) to build both MCP manifests and each OpenAI skill's dependency file. The site tests verify each endpoint, the snapshots and the connector's write capabilities.

For an approved brand change, run `pnpm run sites:build ntwrk`. Use the default favicon linked in `apps/ntwrk.party/dist/index.html` for the OpenAI assets. Render the same SVG with transparent corners at 128 × 128 and 512 × 512. Check both file paths and increase the version in the OpenAI manifest.
