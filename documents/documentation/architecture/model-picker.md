# Guardian — The Model Picker

**Written:** 2026-11-28
**Status:** built, and proven live against OpenAI.

---

## 1. The requirement

The model that thinks used to be `LLM_PROVIDER` in a dotfile. It was read
once at boot, changing it meant a restart, and the key it needed lived in
the same file as a dozen other things.

That is the one part of Guardian that still asked the person setting it up
to know a variable name. The embedder had already been fixed — it has a
picker in the console — and the model deserved the same treatment.

The rule is the same one the embedder follows, and the same reason:

> **A user should never have to open a dotfile to choose how Guardian
> thinks, and should never have to read a stack trace to find out that a
> choice does not work.**

## 2. The catalogue

| provider | default model | needs a key | notes |
|---|---|---|---|
| OpenAI (ChatGPT) | `gpt-6-luna` | yes | the fast, cheap one — a child is waiting |
| Another provider | — | yes | any OpenAI-shaped chat API; the "their provider of choice" option |
| Local (Ollama) | — | no | on this machine, no bill |
| DeepSeek | `deepseek-flash` | yes | what it was already running |
| Groq | `openai/gpt-oss-120b` | yes | very fast, smaller models |
| MiniMax | `MiniMax-M2.5` | yes | the key already in `.env` |

Every provider is **always listed**, including the ones with no key. A list
that only shows what happens to be configured is deep settings with extra
steps: the user cannot see the option they want, only the one that is
already on. What changes is the badge beside it — *in use*, *needs a key*,
*key saved*, or the reason a test failed.

## 3. Why `gpt-6-luna`

It is a **latency** decision, not a cost decision.

In-game chat is one or two sentences, and a child waiting on a reply does
not want to wait for a frontier model to think. DeepSeek was already on
`deepseek-flash` for exactly this reason — its own comment in the config
says *"a turn must land in under a second"*. Luna is OpenAI's most
efficient family, built for high-volume focused tasks, at $0.1 / $0.5 per
million tokens.

`gpt-4o` and `gpt-4o-mini` are **not** offered. OpenAI deprecated both;
they retire on **2027-01-14**. They are the names most people reach for
and they are on their way out.

## 4. The GPT-6 wire format

OpenAI is OpenAI-shaped, so it reuses the same `chat/completions` client
as the other providers. What it does *not* share is the wire format of the
older ones, and the differences are not cosmetic — each one produces a
confusing error when you get it wrong.

Measured against OpenAI's own model documentation:

| thing | what it is | why it matters |
|---|---|---|
| `max_completion_tokens` | the renamed output-token field | `max_tokens` is rejected by the newer models |
| `reasoning_effort: "none"` | reasoning off | the default is `medium`, which is a pause before every reply. OpenAI's model page says Chat Completions supports function calling **only** with `none` |
| no `temperature` | omitted unless asked for | a reasoning model can refuse a temperature it does not like, and the error does not say so |

## 5. How a choice is made

Three rules, the same three the embedder follows:

1. **It is probed before it is believed.** "OpenAI — no API key", "the key
   was rejected", "that model does not exist", "rate limited" are answers.
   A stack trace is not.
2. **It is remembered.** It lives in `ui_preferences` under `chat.model`,
   so it survives a restart without anyone touching a dotfile.
3. **A broken choice degrades loudly — and differently from the embedder.**

The third one is the rule the embedder does not need.

The embedder can fall back to a deterministic local vectoriser, because
"roughly right" beats "empty". **A model cannot.** Falling back would mean
the companion keeps talking in a voice the user did not choose and never
says so. So when the chosen model cannot be built or fails, the runtime
**keeps the last working client** and the status says which one is really
running and why the choice is not in effect. The panel shows it:

```
✓ Bedrock     watcher running — waiting for the iPad to join
```

…and for the model:

> Guardian is still thinking with DeepSeek.

## 6. Where the key lives

In `.local/credentials.json`, mode `0600`, never committed.

Keys are **namespaced by role**: `chat:openai` and `embedder:openai` are
different keys for the same company. Switching the embedder can never
quietly change the brain.

Keys saved *before* the namespace existed live under the bare provider name.
They are still the user's, so a namespaced lookup falls back to the bare
name — a key typed yesterday does not vanish today because the storage
layout changed underneath it.

## 7. The OPENAI_* fallbacks are gone

`config/groq.js`, `config/minimax.js`, `config/ollama.js` and
`voice/voiceConfig.js` used to fall back to `OPENAI_API_KEY` and
`OPENAI_BASE_URL`, back when `OPENAI_` was this codebase's generic name
for an OpenAI-shaped provider.

Now that OpenAI is a provider of its own, those fallbacks are traps:

- a user who sets `OPENAI_BASE_URL` for ChatGPT would have had Groq and
  MiniMax posting to OpenAI's endpoint with the wrong model name;
- an `OPENAI_API_KEY` would have been sent to Groq;
- `OPENAI_MODEL=gpt-6-luna` would have been sent to a local Ollama, which
  has never heard of it;
- the voice service would have posted to OpenAI's speech endpoint with a
  MiniMax key.

Each of those fails in a way that looks like a broken provider rather than
a misconfigured one. Each provider now reads only its own variables.

## 8. Where the code is

```
ai/providerRegistry.js     the catalogue, the client factory, the probe
config/openai.js           gpt-6-luna and the GPT-6 wire format
memory/credentials.js      the shared credential store (namespaced)
agent/agentRuntime.js      getLlmClient(), the picker methods, the preference
control/localControlServer.js   /model/provider, /model/provider/probe
companion/ui/              the Model panel
tests/modelPicker.test.js  the picker
```

The model client is resolved **at call time**, not at construction: the
runtime asks for the client when it needs one and rebuilds it if the
choice has changed. That is why switching takes effect on the next thing
Guardian says rather than at the next restart.

## 9. What is not built

- **No automatic fallback between models.** If the chosen one breaks, the
  previous one keeps answering and the panel says so. Silently changing
  the brain is worse than a companion that says nothing.
- **No streaming.** A turn is one request and one reply.
- **No per-turn routing.** One brain for everything. Some of the work
  (building plans) might deserve a stronger model than banter does; that
  is not built.
- **The voice path is MiniMax-only.** Voice and the model are separate
  services, and the MiniMax key currently has no balance — so voice is
  silent until that is topped up.
