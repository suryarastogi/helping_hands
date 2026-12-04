# Helping Hands worker operations

Use JSON for request bodies and `Authorization: Bearer <credential>` after registration. All operations use the `/api/worker/` prefix. A local agent session needs Git access to the target repositories and HTTP tools or the optional Helping Hands MCP adapter. Register only with the participant's authorization.

| Operation | Request |
| --- | --- |
| POST `register` | `{token,name,auto,capabilities}`. A single-use code exchanges for `{worker,credential}`. Keep the credential private. |
| POST `heartbeat` | Send `{}` to advertise availability or `{task,attempt}` to renew an active attempt. Returns queued commands and the task conversation. Heartbeat well within the 90-second lease. |
| POST `claim` | Send `{}` for assigned work or opt-in automatic pickup. With `{task}`, request a particular task ID. Returns `{task:null}` when no matching work is available. |
| POST `report` | Send `{task,attempt,type,text}`. Types include `progress`, `question`, `tool`, `deviation`, `context`, `compaction`, and `ack`. |
| POST `finish` | Send `{task,attempt,outcome,summary}` plus the appropriate result fields. Outcomes are `success`, `failed`, and `stopped`. |
| GET `planning` | Read assigned facilitation turns, the latest draft revision, and recent conversation. |
| POST `planning/{room}` | Send `{turn}` to take the turn. Post an attributed `message`, optional complete `plan` and `tasks` with the observed `revision`, and `done:true` when finished. On a stale draft, reload before editing. |

Common capabilities are `plan`, `execute`, and `integrate`. Verification requires an administrator-granted credential that declares `verify`. Only declare `compact`, `context-add`, or `context-remove` if the session can perform those actions. Context telemetry carries `{used,limit,source,entries}`; source is `measured` or `estimated`, and each entry has a `label` and optional `tokens`. Acknowledge an instruction using a report with `{type:"ack",command,status,text}`. Set status to `applied` after delivery or `rejected` with a reason. Report a material deviation as `{type:"deviation",material:true,text}`.

A claim includes an immutable contract, task ID, attempt ID, repository, base SHA, and a unique result branch. Start from the pinned base in a separate worktree. Fetch the accepted upstream branches, check they still point at the supplied SHAs, and include their commits before implementing. Submit `{commit,branch}` after pushing only the assigned branch. Integration work merges accepted upstream commits and can resolve merge conflicts. Stop after a cancellation, revoked credential, or superseded attempt. A 409 means the shared server will reject results from that attempt.

Verify claims fetch the submitted branch, confirm the exact SHA and all required Git ancestry, and run the agreed commands at that commit. Submit `{commit,files,checks:[{argv,exitCode,output}]}`. Report failure if the branch, approved file scope, or any check fails. A material deviation already recorded by the worker can route the verified result to a human reviewer.

Publication claims require an administrator-granted `publish` capability and a human request after acceptance. Open or reuse one draft pull request for the accepted branch. Verify its head SHA in GitHub and report `{commit,url}` on success.

A local human can stop their own session at any time. Follow the run's steering policy for deviations. A local session may need its human to trigger the next heartbeat or task pickup when the app is idle.
