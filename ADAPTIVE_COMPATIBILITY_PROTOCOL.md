# Turtles Adaptive Compatibility Protocol (TACP)

**Status:** Proposed protocol and implementation plan. No adaptive repair engine or remote model integration is implemented by this document.

## 1. Purpose

Chat interfaces change independently of Turtles releases. DOM selectors, message containers, composer controls, streaming indicators, side panels, and navigation structure can change without notice.

Turtles must detect interface drift, distinguish it from transient failures, recover locally where possible, and optionally request a tightly constrained compatibility proposal when local rules are insufficient.

The goal is not to let a model rewrite Turtles at runtime. The goal is to let Turtles recognize that an adapter is unhealthy, gather a privacy-minimized description of the changed interface, validate a bounded adapter update, and recover without creating an uncontrolled execution path.

## 2. Design principles

1. **Local-first:** normal operation and known repairs require no external API.
2. **Observe before adapting:** collect bounded health evidence before changing an adapter.
3. **Conversation-scoped observation:** prefer a verified conversation root over observing the entire document. If the root cannot be identified safely, use bounded reconciliation rather than broad mutation-triggered scanning.
4. **No execution authority:** an adaptive component may not execute shell commands, modify execution policy, bypass approvals, alter the kill switch, or change the daemon's workspace boundary.
5. **Declarative updates only:** a repair proposal may change a small, typed adapter configuration. It may not provide JavaScript, HTML, shell, regular expressions with unbounded complexity, or arbitrary code.
6. **Validate before promotion:** every candidate must pass structural, semantic, regression, and resource-bound checks.
7. **Fail closed:** uncertain detection pauses command extraction and preserves evidence; it does not guess.
8. **Reversible:** keep the previous known-good adapter and roll back automatically if canary health regresses.
9. **Privacy by default:** do not transmit conversation content, prompts, command blocks, composer text, page text, credentials, or full DOM snapshots.
10. **Auditable:** every diagnosis, proposal, validation, approval, promotion, and rollback is recorded without storing secrets or user content.

## 3. Protocol lifecycle

The repair coordinator follows this state machine:

```text
HEALTHY
  |
  | health invariant fails or drift threshold exceeded
  v
DRIFT_SUSPECTED
  |
  | debounce + collect bounded evidence
  v
DIAGNOSE
  |                         |
  | local rule matches      | no safe local rule
  v                         v
LOCAL_CANDIDATE         REMOTE_PROPOSAL (optional)
  |                         |
  +-----------+-------------+
              |
              v
       CANDIDATE_VALIDATE
              |
       +------+------+
       |             |
     reject        pass
       |             |
       v             v
   SAFE_PAUSE      CANARY
                     |
             +-------+-------+
             |               |
          regression        stable
             |               |
             v               v
          ROLLBACK        PROMOTE
                             |
                             v
                          HEALTHY
```

The remote branch is optional. If no API key is configured, the protocol remains fully functional for local diagnostics, known fallback selectors, safe pause, and rollback.

### Trigger conditions

A repair cycle may start when one or more of these conditions persist beyond a debounce window:

- No assistant messages are found while known conversation content is present.
- Multiple independent message-role signals disagree.
- The composer or send control cannot be identified.
- Streaming detection remains contradictory or permanently active.
- A known adapter invariant fails repeatedly.
- Mutation rate or scan scheduling exceeds a configured budget.
- A content-script/background connection is lost.
- The current adapter fingerprint changes materially.

A single missing selector during page load is not sufficient. Startup, navigation, streaming, and extension reload are expected transient states.

## 4. Health model and fingerprints

Each DOM adapter exposes a versioned health report. The report contains measurements, not conversation content.

Suggested fields:

- Protocol version and adapter ID/version.
- Site origin and route class; strip conversation IDs, query strings, fragments, and user identifiers.
- Browser major version and extension build identifier.
- A digest of the normalized structural fingerprint.
- Counts for recognized assistant messages, user messages, composers, send controls, and streaming indicators.
- Selector hit/miss counts and which invariant failed.
- Mutation counts and rates over a fixed short window.
- Scan duration, scan errors, backoff state, and content-script connection state.
- A small sanitized structural sample containing tag names and explicitly allowlisted UI attributes only.

Do not include text nodes, innerText, textContent, input values, textarea contents, message IDs, conversation IDs, account IDs, URLs containing identifiers, command payloads, execution results, cookies, tokens, or arbitrary attributes.

Structural sample limits must be enforced before serialization (for example, at most 24 nodes and 2 KiB). Attribute values must be drawn from a strict allowlist such as stable role/test identifiers; generated classes and arbitrary data attributes are excluded by default.

A fingerprint is a drift signal, not proof that the interface is compatible. It must never be used as the sole basis for promotion.

## 5. Local adaptation before remote inference

The local repair registry is the first line of recovery.

It may:
- Try registered selector alternatives for the same semantic role.
- Reorder known selectors using measured reliability.
- Switch between supported message-marker strategies.
- Re-discover a conversation root using registered structural rules.
- Reduce observer scope or enter bounded polling mode.
- Disable a broken observation strategy while preserving a known-good fallback.

It may not:
- Treat arbitrary visible text as a command source.
- Broaden message detection to the entire page as a fallback.
- select a composer or message node solely because it is the only matching element.
- disable idempotency, correlation, approvals, execution limits, or the kill switch.
- silently change adapter host allowlists.

A local rule must declare its preconditions, expected cardinality, resource budget, and regression fixtures.

## 6. Optional model-assisted repair

A remote model is an optional compatibility analyst. It receives only the compact health report and sanitized structural sample described above. It does not receive a screenshot, full HTML, page text, conversation history, command text, or execution output.

The model is asked to return a **candidate declarative adapter patch**, not source code.

### Compact request budget

The initial design target for a simple selector repair is approximately 250–450 input tokens and 80–160 output tokens, excluding provider-specific fixed schema overhead. These are engineering targets, not guaranteed token counts. The daemon must measure actual usage and enforce configurable hard limits (initial suggested ceiling: 800 input tokens and 200 output tokens per attempt).

Only call the remote model after local repair fails and a rate-limited diagnosis is available. Cache results by adapter ID + normalized fingerprint digest. Do not call once per mutation or scan.

### Request contents

A minimal request contains:
- Protocol version.
- Adapter ID and current adapter version.
- Normalized structural fingerprint digest.
- Failed health invariants.
- Existing selector hit counts.
- Sanitized, bounded node/attribute outline.
- Allowed patch operations and hard limits.

No raw page text or user content is included.

### Response contract

The response must conform to a strict JSON schema. The only permitted operations are:
- `add_selector`: add one bounded CSS selector to one existing semantic selector group.
- `disable_selector`: disable one existing selector by exact identifier, without deleting it.
- `set_observation_mode`: select one enumerated mode such as `conversation_root` or `bounded_polling`.

The response must include:
- Protocol version.
- Target adapter ID and exact base adapter version.
- Candidate patch ID.
- Operations with selector group and selector string where applicable.
- Brief rationale tied to supplied evidence.
- Confidence value.
- Required validation profile.

The response must not contain executable code, arbitrary configuration keys, host permissions, network destinations, shell commands, extension permissions, execution-policy changes, or credential-handling instructions.

Structured output guarantees schema shape only. Turtles must still validate every selector, semantic invariant, resource limit, and policy rule locally.

## 7. Candidate validation

Before a candidate can be used:

1. Verify protocol version, adapter ID, exact base version, patch size, and allowed operations.
2. Reject selectors outside the bounded CSS subset. Reject overly broad selectors, expensive constructs, unbounded descendant chains, and selectors that match the entire document.
3. Run the selector against a sanitized current DOM snapshot without executing commands.
4. Check expected cardinality and semantic role: assistant messages must be distinguishable from user messages, tool panels, navigation, sidebars, and hidden templates.
5. Check conversation-root containment and ensure composer/send controls belong to the active conversation.
6. Run golden fixtures for supported and previously supported UI shapes.
7. Run negative fixtures for side panels, usage indicators, navigation, code blocks, hidden buttons, and unrelated UI.
8. Run resource checks for selector time, node count, and scan duration.
9. Store the candidate separately from the active adapter.

A candidate that merely increases the number of matches is not necessarily correct. It must improve the intended semantic invariant without broadening command-source boundaries.

## 8. Canary, promotion, and rollback

A validated candidate enters an observe-only canary state.

During canary:
- It may count and classify candidate message nodes.
- It may compare results with the active adapter.
- It may not execute or submit commands discovered only by the candidate.
- It must not change the daemon's execution mode or approvals.

Promotion requires a successful validation profile and explicit local policy approval. The default policy should require user approval for a model-proposed selector change. A user may separately opt into automatic promotion of a narrowly defined local-registry rule after all deterministic checks pass.

After promotion, keep the previous adapter version available for immediate rollback. Roll back if message-role confusion, false positives, scan storms, latency limits, or command-source boundary checks regress.

The existing Turtles execution ledger, idempotency keys, approvals, turn limits, and kill switch remain authoritative and unchanged.

## 9. Mutation and scan storm containment

The observer itself must be treated as an untrusted workload source.

- Observe the smallest verified conversation subtree possible.
- Ignore mutations originating inside Turtles-owned HUD/cards.
- Coalesce mutation bursts into one scheduled scan.
- Enforce a maximum scan frequency and a per-window mutation budget.
- Avoid rescanning when the normalized conversation fingerprint has not changed.
- Use a single-flight scan lock; never queue an unbounded number of scans.
- Use bounded polling as a fallback when the observer scope is uncertain or mutation rate exceeds budget.
- On repeated failure, open a circuit breaker and pause extraction rather than repeatedly restarting observers or scheduling immediate retries.
- Record observer callback count, affected node count, scan duration, dropped/coalesced triggers, and circuit-breaker transitions.

A whole-document observer may be retained only as a diagnostic fallback with strict rate limits; it must not be the default command-detection trigger.

## 10. Local hook and daemon boundary

The extension reports a typed drift event to the existing authenticated local daemon. The daemon owns repair coordination and any optional remote API call.

A future local hook may accept a TACP/1 report on standard input and return a candidate JSON patch. The hook is a repair interface, not a general command execution interface.

Conceptual invocation (not implemented yet):

```sh
turtles adapter diagnose --stdin --format tacp/1
turtles adapter repair --stdin --dry-run --format tacp/1
turtles adapter apply --candidate <candidate-id>
```

The hook must:
- Accept only a validated TACP/1 report.
- Run with the same least privilege as the local daemon.
- Have no access to the terminal executor's command-submission path.
- Write candidate patches only to a dedicated adapter staging area.
- Require explicit promotion according to local policy.
- Emit a structured audit record and a non-zero exit status on failure.

The extension must not call an external model API directly. API credentials must never enter extension storage, browser JavaScript, DOM, messages, logs, crash reports, or Git.

## 11. API credential and cost controls

For an OpenAI-backed repair provider, the API request is made by the local daemon, not the browser extension. Keep the API key in the operating system credential store (macOS Keychain on macOS) or a dedicated secret manager. An environment variable may be used for development, but never commit it or place it in the extension bundle or ordinary Turtles config.

Required controls:
- Remote repair disabled by default until explicitly configured.
- A per-attempt input/output token ceiling.
- A daily and monthly spending ceiling where the provider supports it, plus a local request counter.
- One request per unique fingerprint digest within a cooldown window.
- No automatic retry loops on authentication, quota, or malformed-response errors.
- Explicit timeout and cancellation.
- No provider conversation state required; send each compact report as a self-contained request.
- Log provider, model identifier, token usage, latency, request ID, and outcome, but never the key or raw prompt payload.
- User-visible enable/disable control and immediate revocation path.

If the API is unavailable, over budget, or returns an invalid proposal, Turtles stays in local-only mode and either uses a known-good fallback or pauses safely.

## 12. Initial implementation phases

### Phase A — Instrumentation and containment
- Add health invariants and a structural fingerprint.
- Measure whole-document observer volume and scan scheduling.
- Add coalescing, single-flight scans, mutation budgets, and circuit breaker.
- Add bounded polling fallback and preserve diagnostics.
- Do not add remote API calls yet.

### Phase B — Local compatibility registry
- Move selector alternatives into versioned declarative adapter data.
- Add adapter fixture corpus for current and legacy ChatGPT UI shapes.
- Add candidate validation and observe-only canary.
- Add rollback and adapter provenance.

### Phase C — Optional remote repair hook
- Add TACP/1 report validation at the daemon boundary.
- Add a provider interface and optional OpenAI Responses API implementation.
- Use schema-constrained JSON output and validate all business rules locally.
- Keep API key server-side in the daemon's OS credential store.
- Enforce token/cost caps, caching, cooldown, and audit.

### Phase D — Controlled promotion
- Add user-visible candidate review and promotion.
- Add regression telemetry and automatic rollback.
- Consider opt-in automatic promotion only for local, deterministic, pre-approved registry rules.

## 13. Acceptance criteria

The protocol is not implemented until tests demonstrate:

- Mutation storms do not create unbounded scans, timers, or memory growth.
- A scan is single-flight and duplicate triggers are coalesced.
- Loss of the extension context opens a circuit breaker without hot-looping.
- ChatGPT side-panel and usage-indicator mutations do not become command sources.
- A changed message container is detected as drift rather than treated as an empty conversation indefinitely.
- Local known-good selector alternatives can recover supported fixtures without a remote call.
- Model-proposed patches cannot include code, shell commands, host permissions, or execution-policy changes.
- Invalid, stale, oversized, or low-confidence patches are rejected.
- Candidate-only command blocks are never executed during canary.
- Promotion and rollback preserve the execution ledger and existing safety controls.
- No user message, command, result, credential, or full DOM content appears in remote repair payloads or audit logs.
- API absence, quota exhaustion, or timeout does not prevent local operation.

## 14. Current status and evidence boundary

This document defines a proposed protocol only. The current code already has ChatGPT/Claude/Gemini DOM adapters, a body-wide MutationObserver, a two-second polling fallback, scan backoff for transient failures, and extension-context invalidation handling. It does not yet implement TACP, a conversation-scoped observer policy, a local adapter migration registry, a model-assisted repair hook, or automatic adapter promotion.

Relevant implementation entry points:
- `extension/shared/adapters.js` — DOM adapter definitions and selectors.
- `extension/content.js` — DOM observer, scan scheduling, health failure/backoff.
- `extension/background.js` — extension service worker and authenticated daemon communication.
- `daemon/src/cli.js` and `daemon/src/server.js` — local daemon entry points.

No root cause for the reported spectacular crash is established by this proposal. Phase A instrumentation should capture the failure before selector or recovery changes are made.
