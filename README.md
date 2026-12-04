# Helping Hands v2

Helping Hands is a shared control plane for coding agents. Plan with your team, approve a specific version, and run tasks across local agent sessions and persistent [nanocode](https://github.com/nanocodexyz/nanocode) workers. Independent sessions appear alongside planned runs. [assistant-ui](https://www.assistant-ui.com/components) provides the conversation runtime and primitives. [CoCo](https://github.com/Jorya-Design/CoCo) informed the planning workflow, and [affectUI](https://www.affectui.com/components/context-compaction) informed context inspection.

## Start the workspace

```sh
docker compose up --build -d app
docker compose logs app
```

Open [http://localhost:8080](http://localhost:8080) and use the first-run setup code from the log to create an administrator. Add a GitHub repository and invite other members in Settings. The service binds to loopback by default. For team access put it behind an HTTPS proxy, set `HH_SECURE_COOKIE=1`, and bind `HH_BIND` to the appropriate local interface. Disable proxy buffering for `/api/events`. The `workspace` volume holds the SQLite database. Back it up using SQLite's backup API or by stopping the app before copying the volume.

## Connect workers

Use **Workers → Connect worker** to scope a single-use registration token to selected repositories. Paste the generated prompt into a Claude, ChatGPT, or other coding session that has Git and HTTP tools. The owner controls automatic pickup and can revoke the credential. The full [worker protocol](docs/worker-protocol.md) is also served at `/worker-protocol`.

For the optional MCP adapter, run `npm ci` on the machine with the agent client, then configure a stdio server with command `node`, argument `/absolute/path/to/helping_hands/worker/mcp.mjs`, and environment variable `HH_SERVER`. `register_worker` holds the issued credential for that adapter process. A pre-provisioned worker can be supplied through `HH_WORKER_CREDENTIAL`.

For a persistent worker select **Persistent worker**, allow automatic pickup, and grant verification if it will run acceptance checks. Set the credential and keys in your shell or Compose environment, then start the profile.

```sh
export HH_WORKER_TOKEN='one-time-code-from-the-workspace'
export GH_TOKEN='repository-scoped-GitHub-token'
export OPENAI_API_KEY='your-inference-key'
docker compose --profile worker up --build -d worker
```

The worker profile supports Linux amd64 and arm64 and pins a nanocode CLI release by SHA-256. Set `HH_NANOCODE_HARNESS=claude` and `ANTHROPIC_API_KEY` for an Anthropic-backed worker. `HH_NANOCODE_MODEL` overrides its model. The worker state volume retains the worker credential across restarts. Use the same repository as the approved run and give the worker enough GitHub access to push its result branches. Treat worker hosts as trusted execution environments. Worktrees isolate concurrent Git changes. The container runs without a Docker socket.

## Run work

1. Create a plan or independent session. Plans have a shared Markdown document, task graph, and conversation. Use **Ask facilitator** to give any planning-capable worker one turn.
2. Set task dependencies, file scopes, and optional acceptance checks. Checks are argument arrays such as `[["npm","test"]]`.
3. Review the snapshot and supply a full base commit SHA. Tasks become eligible when their dependencies are accepted. Assign them or allow automatic pickup.
4. A trusted verifier checks the submitted commit and approved commands. Failed checks allow up to two repair attempts. Selective human review and material deviations can hold acceptance.
5. For plans, the integration task combines accepted Git commits and passes its own checks. The control plane exposes the integrated result for review. Ask a publication-capable worker to open a draft PR from the run page, or link an existing PR.

Workspace data is shared among signed-in members. Yjs merges live drafts, while the control plane stores authoritative execution records and events in SQLite. A run snapshot is immutable. Worker capability determines which context controls appear. The bundled CLI worker reports task progress, tool names, and an optional prompt-only estimate if `HH_CONTEXT_LIMIT` is set. The current CLI integration delivers steering in follow-up turns and handles stop requests. Local workers can provide more detailed telemetry through the protocol.

## Develop

Use Node 24.13 or later.

```sh
npm ci
npm test
npm run build
npm start
```

For UI development, run `npm run dev` alongside `npm start`. V1 is preserved in Git history.
