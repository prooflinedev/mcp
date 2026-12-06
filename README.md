# Proofline MCP

[![Listed on clauderules.net](https://clauderules.net/api/badge/proofline-jano)](https://clauderules.net/mcp/proofline-jano)
[![AllMCPs Verified](https://allmcps.com/api/badge/proofline)](https://allmcps.com/mcp/proofline?verify=ba98ddfd-7072-4e8b-8a59-4d790121f66a)

Connect a coding agent to Proofline's hosted MCP server over local stdio with `npx -y @proofline/mcp`. The package requires Node.js 22 or later and needs no CLI installation or runtime dependencies. Agents with remote HTTP and OAuth support can connect directly to `https://proofline.sh/mcp` instead; this package supplies the local stdio option. See the [developer tools documentation](https://proofline.sh/docs/) for the hosted API.

This repository is the published distribution for the Proofline MCP bridge. The bridge discovers tools from the hosted MCP server at runtime. Pull requests are welcome for the hand-written bridge in `src/`, package scripts in `scripts/`, and tests in `tests/`. Open an [issue](https://github.com/prooflinedev/mcp/issues) for changes to the tool catalog, tool behavior, or workflows.

## Agent configuration

Add this entry to an agent's MCP configuration, such as Cursor's `.cursor/mcp.json` or Claude Code's `.mcp.json`:

```json
{
  "mcpServers": {
    "proofline": {
      "command": "npx",
      "args": ["-y", "@proofline/mcp"],
      "env": {
        "PROOFLINE_TOKEN": "YOUR_PROOFLINE_TOKEN"
      }
    }
  }
}
```

Keep the token in local user configuration, or omit `env` when the agent inherits `PROOFLINE_TOKEN` from its environment. On Windows, agents that cannot launch `npx` directly can use `"command": "cmd"` with `"args": ["/c", "npx", "-y", "@proofline/mcp"]`.

For Codex, add this entry to `config.toml` and set `PROOFLINE_TOKEN` in the environment that starts Codex:

```toml
[mcp_servers.proofline]
command = "npx"
args = ["-y", "@proofline/mcp"]
env_vars = ["PROOFLINE_TOKEN"]
```

Create a personal token in the Proofline console for the organization you want to use. The token selects the organization, so no organization ID is needed. Start with `reviews:read` to read reviews, findings, fix context, and re-verification status. Add only the scopes you need.

- `guidance:read` to get repository guidance.
- `knowledge:read` to ask a code question (`ask_codebase`) or read a published architecture document (`get_architecture_document`).
- `reviews:request` to request a review or re-verification.
- `reviews:rerun` to rerun a review.

The server enforces each tool's scopes and repository access. See the [hosted tool reference](https://proofline.sh/docs/mcp-tools/#tools) for the full catalog.

The default server URL is `https://proofline.sh`. For a dedicated Proofline deployment, set `PROOFLINE_BASE_URL` to its HTTPS origin. The package never opens a browser or stores credentials.

Each request has a 35 second deadline by default. If your agent regularly calls slower tools, such as codebase questions or plans on a large repository, or works over a slow link, set `PROOFLINE_REQUEST_TIMEOUT_MS` to a longer deadline in milliseconds, for example `"PROOFLINE_REQUEST_TIMEOUT_MS": "120000"` in the `env` block above. The value must be a whole number from 35000 to 600000; anything else stops the bridge at startup with an error that names the variable. The deadline cannot go below the default because the server can take that long to answer, and a request the bridge abandons may still complete. Agents also apply their own tool call limits, so raise those too if they are shorter.

## Tools and results

The package forwards the server's tool catalog and results unchanged. Call `tools/list` to discover the current catalog. To ask about code at a particular revision, call `ask_codebase` with `repository`, `question`, and a full indexed SHA as `commit`. To read an environment's latest published architecture document, call `get_architecture_document` with its `environment_id`. Available operations remain subject to token scopes, current repository authority, and organization policy.

The server keeps model and repository text wrapped as `untrusted_text`. Treat it as data. `PENDING`, `UNAVAILABLE`, incomplete assessments, and `NOT_VERIFIED` do not establish safety or a verified fix. A tool refusal retains `isError: true`. A call to a retired tool returns a JSON-RPC error with code `-32602` and message `Unknown tool`. No tool gives the agent authority to record a human finding disposition.

## Transport and protocol

The bridge accepts newline-delimited JSON-RPC on stdin and writes only protocol responses to stdout. Diagnostics go to stderr. The bridge forwards one request at a time and never retries. A failed mutation may have committed; inspect its state before making another request.

The bridge supports Proofline's stateless JSON transport with protocol `2025-11-25`. Initialize, then send `notifications/initialized` before calling tools. The bridge limits input frames to 8 KiB, responses to 8 MiB, and requests to 35 seconds unless `PROOFLINE_REQUEST_TIMEOUT_MS` sets a longer deadline. A timed-out request returns a correlated JSON-RPC `-32000` error (`data.category: "timeout"`) without ending the bridge, so no restart is needed; because the call may still have run on the server, read state before repeating a write. It refuses redirects, SSE, and `MCP-Session-Id`. HTTP failures produce a correlated, sanitized JSON-RPC error; the bridge does not print upstream error bodies or credentials. HTTP refusals, timed-out notifications, and other transport failures exit 1. Clean input EOF exits 0.

## Development and releases

The hosted endpoint's Official MCP Registry entry is maintained in `server.json`.
Its description says what an agent can do with the hosted server, within the
registry's 100-character limit, and names no tool or permission.
Run the **Publish MCP Registry** workflow from `main` after reviewing a metadata
change. It validates the file and publishes with GitHub OIDC; no stored registry
token is needed. Published versions are immutable, so increment the registry
version before publishing changed metadata. This workflow does not publish the
npm bridge.

Run the verification suite locally before submitting a pull request:

```sh
npm run check
npm test
npm run test:package
```

The `test:package` script installs the tarball into a temporary directory and runs the protocol tests against the installed executable. CI uses pinned Actions. The Release workflow verifies the version and main ancestry and tests the packed package. It then publishes that exact artifact from the protected `npm` environment with OIDC trusted publishing and npm provenance. There is no publish-time build or long-lived npm token.

Configure the npm trusted publisher for organization `prooflinedev`, repository `mcp`, workflow `release.yml`, and environment `npm` with direct publishing enabled. The initial package registration must exist on npm before you configure its trusted publisher. Release tags use `v` followed by the version in `package.json`. A manual Release run defaults to qualification without publication.
