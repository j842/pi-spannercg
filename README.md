# pi-spannercg

Connect [Pi](https://pi.dev/) to [SpannerCG](https://github.com/cloudspannerecosystem/spannercg) shared code graphs. Query verbatim line-numbered source, call paths (including dynamic dispatch), blast-radius dependents, and cross-repo code in a single tool call.

Works on both **Earendil Pi** (`@earendil-works/pi-coding-agent`) and **upstream Pi** (`@mariozechner/pi-coding-agent`) with zero runtime npm dependencies. Requires Node **22.16 or newer**.

## Install

From npm:

```sh
pi install npm:pi-spannercg
```

Or from a local checkout:

```sh
pi install ./pi-spannercg
# or try without installing:
pi -e ./pi-spannercg
```

## One-time setup

After installing, open Pi and ask:

> "Set up SpannerCG"

Pi will walk you through checking Node.js, verifying `gcloud` Application Default Credentials (or local Spanner Omni), connecting this machine, and testing the connection with `spannercg_list_repos`.

You can also connect directly from your terminal:

```sh
npx -y @google-cloud/spannercg@0.1.19 connect
```

SpannerCG hot-reloads `~/.config/spannercg/config.json` automatically, so no Pi restart is needed after connecting.

## How it works on both Pi distributions

| Pi distribution | MCP integration | Tool names | System prompt hook |
| --- | --- | --- | --- |
| **Earendil Pi** (`@earendil-works/pi-coding-agent`) | Registers `"spannercg"` via `pi.registerMcpServer()` (`exposure: "direct"`); managed in `/mcp` and overridable via `mcp.json` | `mcp__spannercg__spannercg_explore`, `mcp__spannercg__spannercg_list_repos` | `event.systemPromptOptions.sections.spannercg` |
| **Upstream Pi** (`@mariozechner/pi-coding-agent`) | Lazy, zero-dependency stdio JSON-RPC 2.0 MCP bridge registered via `pi.registerTool()` | `spannercg_explore`, `spannercg_list_repos` | Returns `{ systemPrompt }` from `before_agent_start` |

The extension automatically detects whether `pi.registerMcpServer` is present and picks the right path.

### Quiet by default in non-onboarded repos

- **Onboarded repo** (`spannercg.json` or `.spannercg/` found in the workspace or a parent directory): injects concise SpannerCG guidance so the agent reaches for explore before `grep`/`find`/`read`, and shows `SpannerCG · <repoId>` (or `SpannerCG · local`) in the footer.
- **Unindexed repo with a shared instance configured**: adds a short two-line note telling the agent to use built-in tools locally and only query SpannerCG for other repos on the shared instance.
- **Unindexed repo and no shared instance configured**: adds nothing to the system prompt and leaves the footer untouched.

## What's included

- **Extension (`src/index.ts`):** dual-mode MCP integration, conditional system prompt guidance, footer status, and `/spannercg` command.
- **Skills (`skills/`):**
  - `spannercg` — guides the agent on when and how to query the code graph versus built-in file tools.
  - `spannercg-setup` — walks through one-time Cloud Spanner or local Spanner Omni connection setup.

## Commands

| Command | Action |
| --- | --- |
| `/spannercg status` | Show active mode (native MCP vs stdio bridge), repo onboarding state, instance coordinates, and resolved command |
| `/spannercg repos` | Query `spannercg_list_repos` and display available repositories on the shared instance |
| `/spannercg setup` | Show current connection state and setup commands |
| `/spannercg reconnect` | Re-register the native MCP server or restart the stdio bridge process |

## Configuration

The extension uses a locally installed `spannercg` binary on `PATH` when available, otherwise falls back to `npx -y @google-cloud/spannercg@0.1.19 serve --mcp`.

| Environment variable | Effect |
| --- | --- |
| `PI_SPANNERCG=off` | Disable the extension (`0`, `false`, `none` also accepted) |
| `PI_SPANNERCG_MODE` | `auto` (default), `native`, or `bridge` (forces the built-in stdio bridge and unprefixed tool names even on Earendil Pi) |
| `PI_SPANNERCG_BIN` / `SPANNERCG_BIN` | Explicit path to the `spannercg` executable |
| `PI_SPANNERCG_SPEC` | Override the npm package spec passed to `npx` (default `@google-cloud/spannercg@0.1.19`) |
| `PI_SPANNERCG_EXPOSURE` | Native MCP exposure: `direct` (default), `deferred`, `codemode`, or `hidden` |
| `PI_SPANNERCG_TIMEOUT_MS` | Per-request MCP timeout in milliseconds (default `120000`) |
| `SPANNERCG_MCP_TOOLS` | Comma-separated tool allowlist in bridge mode (default `explore,list_repos`; supports `search`, `node`, `callers`, `callees`, `impact`, `files`, `status`) |

## Development

```sh
npm install
npm run verify
```

## Releasing to npm

Releases publish automatically from GitHub Actions using npm OIDC Trusted Publishing ([`.github/workflows/publish.yaml`](.github/workflows/publish.yaml)) — no `NPM_TOKEN` secret is required.

One-time setup:

1. Create the public GitHub repository `https://github.com/j842/pi-spannercg` and push `main`.
2. Publish the package name once from a terminal (npm requires a package to exist before Trusted Publishing can be configured):
   ```sh
   npm login
   npm publish --access public
   ```
3. In [npm package access settings](https://www.npmjs.com/package/pi-spannercg/access), add a **Trusted Publisher** for **GitHub Actions**:
   - **Organization or user:** `j842`
   - **Repository:** `pi-spannercg`
   - **Workflow filename:** `publish.yaml`
   - **Environment name:** *(leave blank)*
   - **Allowed actions:** direct publishing with `npm publish`

Subsequent releases run from a clean checkout:

```sh
npm version patch
git push origin main
git push origin "v$(node -p 'require("./package.json").version')"
```

`npm version` keeps `package.json` and `extension-manifest.json` in sync, and pushing the matching `v*` tag triggers CI verification, tarball testing against the real Pi CLI, and OIDC publication with provenance.

