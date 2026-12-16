# Hand a coding scope to the managed writer

Use the coordinator owner's private Unix socket, `agent.sock` in the state directory.
The boot policy must set `coding_intake.localOperator = true` and name `unixOwner`
as a responder on each selected plan. A remote peer cannot change scope modes.

Send one JSON line per connection. First ask for the active address:

```json
{"type":"coding","command":{"type":"inspect"}}
```

Copy `coordinator`, `lane`, and `epoch` from the result into each operator request.
Read the address again after a restart. Replace the example ID with the original
request ID of a configured plan. List all plans needed to cover the scope together.
Supply 1 to 64 IDs. Each ID and each `inventoryRef` must contain 1 to 256 ASCII
characters from `[A-Za-z0-9._:/@-]`.

```json
{"type":"coding","command":{"type":"operate","coordinator":"fixture","lane":"example","epoch":"1","action":{"type":"beginDrain","requestIds":["example-request"]}}}
```

1. Save the `token` and `since` from the `draining` outcome. Starting another drain invalidates the previous inventory.
2. Check earlier work, including legacy and outside writers. Stop if you cannot prove quiescence.
3. Send the same request with `action.type` set to `completeDrain`. Include `action.inventory` with the saved `token` and `since`, an `inventoryRef`, `observedAt` in Unix milliseconds, and `quiescent: true`. Observe the scope at or after `since`. The inventory must stay within 60 seconds of the coordinator clock and cannot be in the future.
4. Wait for `result.outcome.type` to be `managed`. You can repeat `completeDrain` with the same inventory while it is fresh.

Check both failure responses on every command:

- A `failure` frame reports a request error. Check the owner, lane, plan permissions, and input format. Unexpected runtime errors also use this channel.
- A `coding_result` frame with `result.outcome.type` set to `blocked` reports a failed transition. Resolve `result.outcome.reason` before retrying.

## Check the native targets

The coordinator checks working directories and worktree requests against draining
and managed scopes, with or without a native policy. A checkout path covers itself
and its descendants. A repository ID such as `team/project` matches whole path
components anywhere in a path or clone URL, including `team/project.git`. That can
also match an unrelated directory with the same name, but not `team/project-other`.
List canonical checkout paths for differently named clones and symlinks. The
coordinator does not resolve links or infer a target from chat text.

A saved gate must name its scope or the coordinator refuses to open that store.
If a live claim update is unreadable, the coordinator keeps its last known target
and refuses new worktree allocations until a valid update arrives for that claim.
Chat outside the known targets continues.

## Return a scope to legacy

Send `{"type":"disable"}` as the action to stop new managed admissions and grants
across the coordinator. Keep the policy and readers installed so existing decisions
and inspections can finish. Wait for all leads to resolve and retire. Send the same
scope and saved drain identity with action type `release`. Its inventory must have a
different `inventoryRef` than `completeDrain` and an equal or later `observedAt`.
The coordinator compares references within this drain, not across all inventories.
Wait for the `legacy` outcome before permitting a legacy writer. The action
`{"type":"enable"}` restores admissions for managed scopes without renewing expired plans.
