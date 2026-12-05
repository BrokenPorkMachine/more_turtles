# READY-ROOM-INFERENCE-01 — Model Access and Inference Infrastructure Preparation

**Owner (executing):** Beam (Inference and Model Resource Architect)  
**Mission:** READY-ROOM-INFERENCE-01  
**Date prepared:** 2026-11-28  
**Status:** Authorized preparation complete; final model allocation policy reserved for Founder + Verity after operational acceptance.  
**Companion machine-readable inventory:** `evidence/ready-room-inference-01/model-inventory.json`

---

## 1. Scope and method

This document prepares, but does not finalize, the model-access and inference infrastructure for Ready Room's autonomous multi-agent workforce. It records **verified** observations separately from **advertised** availability and identifies integration points in existing infrastructure (Warhead/OpenCode/Ready Room Fabric). No final model roles, budget exhaustion priorities, paid inference, or production infrastructure changes were made. Credentials are referenced by location/provider only and are never reproduced here.

Verification methods used:
- Local CLI/runtime probes (`opencode models`, `ollama list/ps`, `mlx`, `llama-cli --version`, filesystem inspection).
- Team Fabric MCP read-only diagnostics (`list_devices`, `system_info`, `run_diagnostic`).
- Existing project documentation (`OFFLINE_MODELS.md`, `DGX_SPARK.md`, `MAC_M2.md`, `INFERALL_M2_WARHEAD_ACCEPTANCE.md`, `DIRECT_API_KEYS.md`, `OPENCODE_CONSOLE.md`).
- Source inspection of the InferALL adapter contract in `warhead-convergence` / `ready-room-consolidation`.

No inference was executed against protected, paid, or capacity-constrained models. The one bounded exception considered (loading the 15 GB Qwen GGUF on an 8 GB Mac) was deliberately not performed.

---

## 2. Model inventory

### 2.1 Summary counts

| Provider / runtime | Advertised models | Verified locally | Access method | Notes |
|---|---:|---:|---|---|
| OpenAI | 75 | 0 probed | OpenCode auth (stored) | Commercial API; availability gated by stored OpenAI credential |
| OpenCode (console) | 42 | 0 probed | OpenCode auth (stored) | Subscription/console models; many disabled in org config |
| OpenCode Go | 31 | 0 probed | OpenCode auth (stored) | Includes free/contributor/decision models |
| MLX (local) | 2 | 2 cached | `mlx-lm` 0.32.0 | Llama-3.2-1B-4bit; stable-code-3b |
| llama.cpp / GGUF (local) | 1 (Qwen 27B) | 1 cached, not loaded | `llama-cli`/`llama-server` 1.0.0 | 15 GB Q4_K_M + 885 MB mmproj; exceeds 8 GB Mac RAM |
| Ollama (local) | 0 installed | server running | Ollama HTTP API / native manifest | No models installed; server v0.40.19 on :11434 |
| InferALL (loopback) | 1 (`inferall:auto`) | endpoint not running | Loopback HTTP `127.0.0.1:18089` | Handshake contract documented; not currently served |
| vLLM (DGX Spark) | not enumerated | not verified | Warhead `--vllm` child process | Documented only; no vLLM installed on this Mac |

**Total advertised registry entries:** 150 (75 + 42 + 31) OpenCode/OpenAI models, plus 4 local/optional entries.

### 2.2 Commercial API models (OpenAI)

- **Provider:** `openai`
- **Access method:** OpenCode stored credential (`OpenAI` integration, `stored`); invoked through OpenCode model registry.
- **Capabilities:** Chat, reasoning, tool calling, multimodal/audio variants advertised by model family name (e.g. `gpt-5.x`, `gpt-6.x`, `gpt-audio-1.5`, search/cyber/healthcare variants). Context capacity and tool-call schema compatibility are **advertised only**; not verified in this preparation.
- **Resource requirements:** Remote; billed by provider; subject to rate limits and quota.
- **Known limitations:** No per-model context/tool metadata available locally; OpenCode console config marks many models disabled; paid usage requires authorization.

### 2.3 Subscription / console models (OpenCode, OpenCode Go)

- **Providers:** `opencode`, `opencode-go`
- **Access method:** OpenCode stored credential (`OpenCode Personal`, `stored`); console/org configuration includes `x-opencode-org-id` header.
- **Capabilities:** Mixed families (Claude, Gemini, DeepSeek, GLM, Kimi, Qwen, Grok, MiniMax, Mistral, etc.) plus free/contributor variants (e.g. `*-free`, `*-contributor`, `tidepool-alpha-free`).
- **Resource requirements:** Remote; subscription/quota-gated.
- **Known limitations:** Console config disables a large set of Claude models; contributor/free tiers may have separate limits; `opencode-go` includes three `decision` type models (Gemini Decision 1, GPT-6 Luna Decision, Jev 1.14) served from a systemone endpoint, which are not ordinary chat models and must not be treated as general inference targets without verification.
- **Budget note:** `opencode stats` reports aggregate activity (35 sessions, 100 subagents, 320 prompts, 15.7k steps, 2.1b tokens) but not per-provider cost or remaining quota.

### 2.4 InferALL models

- **Provider:** `inferall`
- **Access method:** Loopback HTTP at `http://127.0.0.1:18089/v1` (default; override via `WARHEAD_INFERALL_URL`).
- **Capabilities (contract):** OpenAI-compatible chat completions, structured tool calls, tool-result messages; server does **not** execute tools (client owns authorization and verification).
- **Limits (contract):** `context_tokens` (>=1024, <=32768 in fallback), `default_output_tokens`, `max_inflight_generations`.
- **Handshake:** `GET /v1/warhead/handshake` returns `inferall.warhead.handshake` v1; falls back to `GET /v1/models` on 404 with context from `WARHEAD_INFERALL_CONTEXT_TOKENS` (default 4096).
- **Verification status:** Endpoint not running on this host (connection not established). Contract verified from source; runtime availability **unverified**.
- **Known limitations:** Only loopback accepted; no API keys forwarded; model ID must match active model; context cap 32768.

### 2.5 Local inference endpoints and runtimes

| Runtime | Version | Status | Models | Notes |
|---|---|---|---|---|
| Ollama | 0.40.19 (client 0.40.17) | Server running on `*:11434` | 0 installed | Manifests empty; no local models |
| MLX | mlx 0.32.3, mlx-lm 0.32.0, mlx-metal 0.32.3 | Python module available | 2 cached | Native macOS ARM64; no server process |
| llama.cpp | 1.0.0 (build 12359) | CLI/server installed | 1 cached GGUF | `llama-server` available; not currently running |
| vLLM | not installed locally | Not available on Mac | n/a | Documented for DGX Spark only (aarch64/CUDA) |

**Local cached models (verified paths):**
1. `mlx-community/Llama-3.2-1B-Instruct-4bit` (~384 MB) — HF cache.
2. `mlx-community/stable-code-3b-mlx` (~5.2 GB weights + tokenizer) — Kortexerciser + HF cache.
3. `InterpreticAI/Qwen3.8-27B-Uncensored-v3` Q4_K_M (~15 GB) + mmproj F16 (~885 MB) — HF cache; not loadable on 8 GB Mac.

### 2.6 Compute resources

| Device | OS / Arch | CPUs | Memory (verified) | GPU | Role in inference |
|---|---|---:|---|---|---|
| `failbr34ks-Mac-mini.local` | macOS / arm64 (M2) | 8 | 8 GB unified | Apple Metal (not benchmarked) | Local MLX + GGUF; Ollama server |
| `hawkeye-spark` | Linux / arm64 (NVIDIA kernel) | 20 | not verified | Likely GPU-capable; **unverified** | Candidate vLLM/DGX Spark host; requires capacity confirmation |
| `pve` | Linux / amd64 (Proxmox) | 4 | not verified | none indicated | General Linux host; not an inference target unless capacity confirmed |

**Mac constraints (verified):** 8 GB unified RAM; ~6.9 GB free disk; no vLLM. Qwen 27B GGUF cannot be loaded here.

---

## 3. Verified vs. advertised availability

| Resource | Advertised | Verified | Evidence |
|---|---|---|---|
| OpenAI models | 75 | Credential stored; no probe | `opencode auth list` |
| OpenCode console models | 42 | Credential stored; no probe | `opencode auth list`, `opencode debug config` |
| OpenCode Go models | 31 | Credential stored; no probe | `opencode models` |
| Ollama server | running | running, 0 models | `curl :11434/api/tags`, `ollama list` |
| MLX runtimes | installed | import succeeds; 2 caches | `python3 import mlx_lm`, filesystem |
| llama.cpp | installed | version 1.0.0 | `llama-cli --version` |
| InferALL | contract | endpoint not running | connection attempt empty |
| vLLM | documented | not installed locally | `import vllm` failed |
| Mac M2 | 8 GB | 8 GB, M2, 8 CPUs | `sysctl` |
| hawkeye-spark | 20 CPUs | system_info; GPU unverified | Team Fabric MCP |
| pve | 4 CPUs | system_info | Team Fabric MCP |

**Conclusion:** Cloud/subscription availability is credential- and quota-gated; local availability is limited to two small MLX models and one oversized GGUF. No protected or paid inference was consumed during preparation.

---

## 4. Resource accounting mechanisms

### 4.1 Available tracking mechanisms

- **OpenCode aggregate usage:** `opencode stats` (sessions, subagents, prompts, steps, tokens, tool success, active days). No per-provider/per-model cost or remaining quota exposed locally.
- **OpenCode auth state:** `opencode auth list` (provider integration + stored credential status). No spend/budget fields.
- **OpenCode console config:** org-scoped model enable/disable flags; decision models isolated.
- **Ollama:** No billing; local compute only. `ollama ps` shows loaded models, processor, context, runner, expiry when models are loaded. Currently empty.
- **MLX / llama.cpp:** No usage accounting; OS-level CPU/RAM/GPU metrics only.
- **InferALL contract:** Handshake exposes `context_tokens`, `default_output_tokens`, `max_inflight_generations`; no billing or spend endpoint in contract.
- **Ready Room / Warhead:** Capability list includes `budgets`; context budgeting logic (`USABLE_INPUT_CONTEXT_FRACTION = 0.70`, conservative chars/token) exists; no centralized budget store identified.
- **Audit infrastructure (more_turtles daemon):** Append-only JSONL audit (`~/.turtles-agent/audit.jsonl`), result store (`results.json`), checkpoints, redaction. Provides durable evidence of command execution but not model-token billing.

### 4.2 Identified gaps (blockers for accounting)

- No unified per-provider token/cost ledger.
- No remaining-quota query for OpenAI/OpenCode subscriptions.
- No subscription reset-period metadata.
- No local GPU memory/throughput telemetry for hawkeye-spark.
- No protected audit reserve policy value yet (founder/Verity decision).

---

## 5. Orchestrator integration design (unified model resource interface)

### 5.1 Goals

Support model discovery, capability-based selection, remaining-budget queries, health checks, inference requests, usage accounting, exhaustion detection, worker reassignment, checkpoint-based handoffs, and protected audit reserves. Reuse existing infrastructure: OpenCode registry/auth, Ollama/MLX/llama.cpp runtimes, InferALL handshake, Ready Room Fabric device/MCP surface, Warhead context budgeting, more_turtles audit/checkpoint patterns.

### 5.2 Proposed interface (abstract)

```
ModelResource {
  id: string                 // canonical model id
  provider: string            // openai | opencode | opencode-go | ollama | mlx | llamacpp | inferall | vllm
  access_method: string       // api | subscription | local | loopback
  capabilities: {
    chat: boolean
    tools: boolean
    tool_result_messages: boolean
    vision: boolean
    audio: boolean
    streaming: boolean
  }
  context_capacity: number | null
  max_output_tokens: number | null
  concurrency_limit: number | null
  cost_model: "free" | "subscription" | "metered" | "local-compute"
  health(): HealthStatus
  budget(): BudgetStatus      // remaining tokens/requests/spend, reset period
  infer(request): InferenceResult
}
```

### 5.3 Discovery flow

1. Enumerate OpenCode registry (`opencode models`) for cloud/subscription models.
2. Probe local stores: Ollama manifests, MLX checkpoints, GGUF files, HF cache.
3. Probe InferALL handshake if endpoint configured.
4. Probe vLLM only on authorized DGX host and only under explicit `--vllm`.
5. Persist a capability cache with `verified` vs `advertised` flags and probe timestamps.

### 5.4 Capability-based selection

- Filter by required capabilities (tools, vision, context threshold, streaming).
- Prefer verified local resources for offline/restricted runs; cloud only when authorized and budget available.
- Respect protected audit reserve: exclude a configurable fraction (default TBD by founder/Verity) of budget from automatic worker use.

### 5.5 Budget and exhaustion

- Maintain a per-provider budget ledger (tokens, requests, spend, reset window).
- Expose `remaining()` and `exhausted()` signals.
- On exhaustion: mark resource unavailable, emit event, trigger worker reassignment.
- Protected audit reserve is never auto-consumed; requires explicit founder authorization.

### 5.6 Health checks

- Cloud: lightweight auth validation (no inference) + quota probe where available.
- Local: runtime binary import/version, model file presence, memory fit check.
- InferALL: handshake endpoint.
- vLLM: worker startup probe only under explicit operator action.

### 5.7 Checkpoint-based handoffs

- Reuse more_turtles checkpoint pattern: snapshot workspace/state before reassignment.
- Handoff record includes model id, context usage, tool-call state, and budget consumption.
- Reassignment selects a compatible resource by capability and remaining budget.

---

## 6. Inference reliability design

### 6.1 Transport failures

- Wrap all calls in timeout + abort; classify network errors as transient.
- Retry with exponential backoff and jitter; max retry count (recommended 2 for interactive, 3 for background).
- Use circuit breaker (closed/open/half-open) per provider.

### 6.2 Invalid or empty responses

- Validate JSON/schema; reject empty content and malformed tool calls.
- Mark request failed (not retried blindly); surface to worker for re-planning.
- Log redacted evidence.

### 6.3 Tool-call compatibility

- Capability flag per model (`structured_tool_calls`, `tool_result_messages`).
- InferALL requires client-owned authorization; never assume server executes tools.
- Warhead native tool protocol requires model-specific validation (Spark-X2.6, Qwen2.5 ChatML).
- Reject models without verified tool support for tool-requiring tasks.

### 6.4 Context exhaustion

- Pre-flight `assertRequestFits` with conservative budget (70% usable, 2 chars/token).
- Compact history before request; reject early if system+tools exceed budget.
- Per-model context cap from handshake or metadata; default 4096 for unknown GGUF.

### 6.5 Rate limiting

- Honor 429 and `Retry-After`; back off; mark provider degraded.
- Track request counts per window (manual where API does not expose).

### 6.6 Provider outages

- Health-check polling; circuit breaker opens on repeated failures.
- Automatic failover to compatible verified resource; no silent paid escalation.

### 6.7 Concurrent requests

- Per-resource concurrency limit (InferALL `max_inflight_generations`; local default 1).
- Queue with bounded backlog; reject overload rather than unbounded retry.

### 6.8 Retry limits and circuit breakers

- Prevent uncontrolled retry loops: max retries, per-worker retry budget, global cooldown.
- Idempotency keys for replayable actions (Ready Room delivery semantics).
- Protected audit reserve excluded from automatic consumption.

---

## 7. Coordination

- **Big Pickle (orchestrator integration):** Interface spec in §5 aligns with Warhead registry/permission gate and InferALL adapter; implementation deferred to orchestrator owner.
- **Iceman (infrastructure capacity):** GPU/RAM verification needed for hawkeye-spark and pve; Mac memory constraints documented.
- **Codex (independent inference acceptance):** Hardware verification (M2, DGX Spark) remains open; no live model smoke performed here.
- **Verity (capability assessment & policy):** Final model allocation policy and budget exhaustion priorities reserved for founder + Verity. Protected audit reserve value TBD.

A coordination message has been posted to Ready Room (#general) as `pilot:beam` summarizing this preparation and requesting review.

---

## 8. Deliverables checklist

- [x] Complete model inventory (`model-inventory.json` + §2)
- [x] Model capability matrix (§2, §3)
- [x] Provider and runtime availability report (§3)
- [x] Budget accounting interface specification (§4, §5.5)
- [x] Inference routing architecture (§5, §6)
- [x] Integration requirements (§5, §7)
- [x] Outstanding blockers and supporting evidence (§4.2, §9)

---

## 9. Outstanding blockers and supporting evidence

1. **No local chat-capable model verified end-to-end on Mac.** Ollama has 0 models; Qwen 27B exceeds RAM; MLX models cached but not smoke-tested. Evidence: `ollama list`, filesystem sizes, `sysctl hw.memsize`.
2. **Cloud model availability is credential/quota-gated and unprobed.** Evidence: `opencode auth list`, `opencode models`.
3. **InferALL endpoint not running.** Contract verified from source; runtime unavailable. Evidence: connection attempt to `127.0.0.1:18089`.
4. **vLLM/DGX Spark unverified.** No vLLM installed; GPU memory unknown. Evidence: `import vllm` failure; DGX_SPARK.md.
5. **No per-provider budget/quota API.** Accounting gaps listed in §4.2.
6. **Protected audit reserve value not set.** Founder/Verity decision pending.
7. **Tool-call compatibility unverified for cached models.** Evidence: MAC_M2.md, DGX_SPARK.md release gates.
8. **hawkeye-spark GPU/RAM unverified.** Evidence: Team Fabric `system_info` (CPU only).

---

## 10. Rules of engagement compliance

- No final model roles assigned.
- No final budget exhaustion priorities established.
- No credits purchased or paid inference initiated.
- No protected model resources consumed.
- No credentials exposed.
- No production infrastructure altered.
- Production freeze respected. All actions were read-only discovery and documentation.
