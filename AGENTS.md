# Agent coordination

See [AGENT.md](AGENT.md) for development conventions.

- Use an isolated branch and checkout for each concurrent task. Only one agent owns a PR at a time.
- Workers on Helping Hands use the worktree, pinned base, dependencies, and branch specified in the current claim. Submit results using that claim's attempt ID.
- Task scope, approval, and acceptance come from the server. Report a material deviation and follow the applicable run policy.
- Report progress, questions, and verified evidence through the [worker protocol](docs/worker-protocol.md).
