# Helping Hands development guide

V2 is a self-hosted workspace for collaborative planning and agent execution. V1 is available in Git history.

- Use Node 24.13 or later and npm. Run `npm test` and `npm run build` before submitting a change.
- Keep collaborative drafts in Yjs. The control plane owns approval snapshots, leases, authorization, and acceptance. UI code reads these states through the API.
- Use the same worker operations for HTTP and MCP. Local sessions and persistent nanocode workers register with a credential scoped to a workspace and repositories.
- Keep worktrees isolated and use attempt branches. Verify checked-out commits and acceptance commands before allowing dependents to run.
- Favor small modules, readable functions, and tests that cover observed behavior from the API or UI.
