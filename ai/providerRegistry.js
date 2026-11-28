// ai/providerRegistry.js
//
// The catalogue a user picks the COMPANION'S BRAIN from, and the thing that
// turns a choice into a working model.
//
// WHY THIS EXISTS
//
// The embedder already has a picker, and it works, and the reason it works
// is that a provider is offered if it can be MADE to work by a user — not
// only if it happens to be configured right now. "OpenAI" is always on the
// list, even with no key, because the user can paste one in. What changes
// is the badge beside it.
//
// The model that thinks was the one thing still stuck in deep settings:
// LLM_PROVIDER in a dotfile, read once at boot, and a restart to change.
// A child should not have to learn a dotfile to get a different brain, and
// the person setting this up should not have to either.
//
// THE SAME THREE RULES AS THE EMBEDDER
//
//   1. A provider is always LISTED, even with no key.
//   2. A choice is PROBED before it is believed. "OpenAI — no API key",
//      "the model does not exist", "rate limited" are answers. A stack
//      trace is not.
//   3. A choice is REMEMBERED, and it survives a restart.
//
// AND ONE MORE, WHICH THE BRAIN NEEDS AND THE EMBEDDER DID NOT
//
// A broken choice must not silently change how the companion thinks.
//
// The embedder can fall back to a deterministic local vectoriser, because
// "roughly right" beats "empty". A model cannot: falling back would mean
// the companion keeps talking in a voice the user did not choose, and never
// says so. So when the chosen model cannot be built or fails, the runtime
// KEEPS the last working one and the status says which one is really
// running and why the choice is not in effect.

const { getGroqConfig, validateGroqConfig } = require("../config/groq");
const { getDeepSeekConfig, validateDeepSeekConfig } = require("../config/deepseek");
const { getOpenAiConfig, validateOpenAiConfig } = require("../config/openai");
const { getMiniMaxConfig, validateMiniMaxConfig } = require("../config/minimax");
const { getOllamaConfig, validateOllamaConfig } = require("../config/ollama");
const { GroqClient } = require("./groqClient");
const { MiniMaxClient } = require("./minimaxClient");
const { OllamaClient } = require("./ollamaClient");
const { credentialFor, hasStoredCredential } = require("../memory/credentials");

// Where each provider's key is filed, and where it lives in the
// environment.
//
// The credentials file is namespaced by ROLE — "chat:openai" rather than
// "openai" — so the OpenAI key for the brain can never silently become
// the OpenAI key for the embedder, and changing one never disturbs the
// other.
const PROVIDERS = [
  {
    id: "openai",
    label: "OpenAI (ChatGPT)",
    blurb: "gpt-6-luna by default — the fast, cheap one, because a child is waiting.",
    local: false,
    free: false,
    requiresKey: true,
    defaultModel: "gpt-6-luna",
    fields: ["apiKey", "model"],
    keyEnvNames: ["OPENAI_API_KEY"],
    notes:
      "gpt-4o and gpt-4o-mini are deprecated and shut down in January 2027, so they are not offered. gpt-6-luna answers on Chat Completions with reasoning turned off, which is what keeps a reply inside a second.",
    buildConfig: (env) => getOpenAiConfig(env),
    createClient: (config) => {
      validateOpenAiConfig(config);
      return new GroqClient(config);
    }
  },
  {
    id: "compatible",
    label: "Another provider",
    blurb: "Any service that speaks the OpenAI chat API — Together, Groq, a local vLLM, a friend's box.",
    local: false,
    free: false,
    requiresKey: true,
    defaultModel: "",
    fields: ["apiKey", "baseUrl", "model"],
    keyEnvNames: ["COMPATIBLE_CHAT_API_KEY"],
    notes:
      "Point it at a base URL and a model name. This is the 'their provider of choice' option, and it is the one to reach for when a model you want is not on this list.",
    buildConfig: (env, options = {}) => ({
      apiKey: options.apiKey || env.COMPATIBLE_CHAT_API_KEY || "",
      baseUrl: String(options.baseUrl || env.COMPATIBLE_CHAT_BASE_URL || "").replace(/\/+$/, ""),
      model: options.model || env.COMPATIBLE_CHAT_MODEL || "",
      temperature: 0.8,
      maxTokens: 600,
      timeoutMs: 30000,
      providerLabel: options.providerLabel || "OpenAI-compatible provider"
    }),
    createClient: (config) => {
      // Address first, then model, then key.
      //
      // This provider is identified by its address — there is no default one
      // to fall back on, and "another provider" without an address is not
      // a thing that can be built. So that is the first thing to say.
      if (!config.baseUrl) {
        throw new Error(
          "No base URL for this provider. It needs one, e.g. https://api.example.com/v1"
        );
      }
      if (!config.model) {
        throw new Error(
          "No model for this provider. It needs one, e.g. the model name they publish."
        );
      }
      if (!config.apiKey) {
        throw new Error("No API key for this provider. Paste one in the panel.");
      }
      return new GroqClient(config);
    }
  },
  {
    id: "ollama",
    label: "Local (Ollama)",
    blurb: "Runs on this machine. No key, no network, no bill.",
    local: true,
    free: true,
    requiresKey: false,
    defaultModel: "",
    fields: ["baseUrl", "model"],
    keyEnvNames: [],
    notes: "Needs Ollama running and a model pulled. Point it at 127.0.0.1:11434 by default.",
    buildConfig: (env) => getOllamaConfig(env),
    createClient: (config) => {
      validateOllamaConfig(config);
      return new OllamaClient(config);
    }
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    blurb: "The one currently answering. Cheap, quick, and it reasons in flash mode.",
    local: false,
    free: false,
    requiresKey: true,
    defaultModel: "deepseek-flash",
    fields: ["apiKey", "model"],
    keyEnvNames: ["DEEPSEEK_API_KEY"],
    notes: "deepseek-flash because a turn has to land in under a second. It is the provider that is live right now.",
    buildConfig: (env) => getDeepSeekConfig(env),
    createClient: (config) => {
      validateDeepSeekConfig(config);
      return new GroqClient(config);
    }
  },
  {
    id: "groq",
    label: "Groq",
    blurb: "Very fast inference on open models. The key is already in your .env.",
    local: false,
    free: false,
    requiresKey: true,
    defaultModel: "openai/gpt-oss-120b",
    fields: ["apiKey", "model"],
    keyEnvNames: ["GROQ_API_KEY"],
    notes: "Fast, but the models are smaller, so it is a good deal for banter and a poor one for planning.",
    buildConfig: (env) => getGroqConfig(env),
    createClient: (config) => {
      validateGroqConfig(config);
      return new GroqClient(config);
    }
  },
  {
    id: "minimax",
    label: "MiniMax",
    blurb: "MiniMax-M2.5, on the key already in your .env.",
    local: false,
    free: false,
    requiresKey: true,
    defaultModel: "MiniMax-M2.5",
    fields: ["apiKey", "model"],
    keyEnvNames: ["MINIMAX_API_KEY"],
    notes: "The key you already have. The probe will tell you whether it has a chat quota.",
    buildConfig: (env) => getMiniMaxConfig(env),
    createClient: (config) => {
      validateMiniMaxConfig(config);
      return new MiniMaxClient(config);
    }
  }
];

const PROVIDER_IDS = PROVIDERS.map((provider) => provider.id);

// Providers that can be selected from the environment alone.
//
// "compatible" is not one of them: it needs a base URL AND a model name,
// and the environment path has no way to know what they should be. It is
// a picker-only provider — the "their provider of choice" option, where the
// user types the address.
const ENV_SELECTABLE_PROVIDER_IDS = PROVIDER_IDS.filter((id) => id !== "compatible");

// The provider used when nothing says otherwise. It matches what the
// system actually runs, and both the environment path and the settings
// manifest read it from here so they cannot drift apart.
const DEFAULT_PROVIDER_ID = "deepseek";

// The environment variable that carries each provider's key. This is the
// map that makes a typed key usable by a provider that expects to read
// its key from the environment.
const PROVIDER_KEY_ENV = {
  openai: "OPENAI_API_KEY",
  compatible: "COMPATIBLE_CHAT_API_KEY",
  ollama: "OLLAMA_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  groq: "GROQ_API_KEY",
  minimax: "MINIMAX_API_KEY"
};

/**
 * The environment a provider should be built with.
 *
 * It takes the provider it is FOR, and it puts that provider's key under
 * that provider's variable name. This matters more than it looks: the
 * credentials are stored per provider, so a probe of "openai" must see the
 * OpenAI key even while the active choice is something else entirely.
 * Reading the active choice's key here would make every freshly typed key
 * look like "no key" at exactly the moment it was most wanted.
 */
function providerEnv(providerId, { env = process.env, credentialsFile } = {}) {
  const provider = String(providerId || "").trim().toLowerCase();
  const next = { ...env };

  if (!provider) {
    return next;
  }

  const key = credentialFor(`chat:${provider}`, env, credentialsFile, PROVIDERS.find((item) => item.id === provider)?.keyEnvNames || []);
  const name = PROVIDER_KEY_ENV[provider];

  if (key && name) {
    next[name] = key;
  }

  return next;
}

function getProviderDescriptor(providerId, env = process.env, { credentialsFile } = {}) {
  const id = String(providerId || "").trim().toLowerCase();
  const descriptor = PROVIDERS.find((provider) => provider.id === id);

  if (!descriptor) {
    return null;
  }

  // "Has a key" means a key the user can use — from the environment OR
  // from the store. Checking only the environment made the panel say "needs
  // a key" about a provider whose key was saved, which is a lie the user
  // has to act on.
  const hasKey =
    descriptor.keyEnvNames.some((name) => Boolean(String(env[name] || "").trim())) ||
    hasStoredCredential(`chat:${id}`, env, credentialsFile, descriptor.keyEnvNames);

  return {
    ...descriptor,
    configured: descriptor.requiresKey ? hasKey : true,
    needsKey: descriptor.requiresKey && !hasKey
  };
}

// The catalogue for the picker.
function listProviders(env = process.env, options = {}) {
  return PROVIDERS.map((provider) => {
    const { buildConfig, createClient, ...descriptor } = getProviderDescriptor(
      provider.id,
      env,
      options
    );
    return descriptor;
  });
}

/**
 * Build a working client from a choice.
 *
 * @param {string} providerId
 * @param {object} options  { apiKey, baseUrl, model, env }
 */
function createLlmClient(providerId, options = {}) {
  const env = options.env || process.env;
  const id = String(providerId || "").trim().toLowerCase();
  const descriptor = PROVIDERS.find((provider) => provider.id === id);

  if (!descriptor) {
    throw new Error(`Unknown model provider "${providerId}". Choose one of: ${PROVIDER_IDS.join(", ")}.`);
  }

  // The environment the provider is built with.
  //
  // It has to carry the provider's OWN key — the one the user saved for it
  // — under that provider's own variable name. Two things depend on that:
  //
  //   - A probe of "openai" must see the OpenAI key even while the active
  //     choice is something else entirely. Reading the active choice's key
  //     made every freshly typed key look absent at exactly the moment it
  //     was wanted.
  //
  //   - The key can live in the credential store rather than in .env, and
  //     the store is where the console puts it. A build that read only the
  //     environment would find no key there and refuse to start.
  const scoped = providerEnv(id, { env, credentialsFile: options.credentialsFile });

  // The values the user typed win over whatever is in the environment.
  if (options.apiKey && PROVIDER_KEY_ENV[id]) {
    scoped[PROVIDER_KEY_ENV[id]] = options.apiKey;
  }

  if (options.baseUrl) {
    scoped[id === "compatible" ? "COMPATIBLE_CHAT_BASE_URL" : `${id.toUpperCase()}_BASE_URL`] =
      options.baseUrl;
  }

  if (options.model) {
    scoped[id === "compatible" ? "COMPATIBLE_CHAT_MODEL" : `${id.toUpperCase()}_MODEL`] = options.model;
  }

  const config = descriptor.buildConfig(scoped, options);

  if (options.model) {
    config.model = options.model;
  }

  if (options.baseUrl && id !== "compatible") {
    config.baseUrl = String(options.baseUrl).replace(/\/+$/, "");
  }

  return descriptor.createClient(config);
}

// A failure the picker can explain in a sentence.
function describeFailure(error) {
  const status = error?.status || null;
  const message = error?.message || String(error);

  if (status === 401 || status === 403) {
    return {
      code: "key_rejected",
      error: message,
      remedy: "The provider rejected that key. Check it, or paste a different one."
    };
  }

  if (status === 404) {
    return {
      code: "unknown_model",
      error: message,
      remedy: "That model does not exist at that provider. Check the model name."
    };
  }

  if (status === 429) {
    return {
      code: "rate_limited",
      error: message,
      remedy: "The provider is rate limiting. This one will work again shortly."
    };
  }

  if (status === 400) {
    return {
      code: "bad_request",
      error: message,
      remedy: "The provider refused the request. The model name or the request shape is wrong."
    };
  }

  if (/key/i.test(message) && /missing|set |no api/i.test(message)) {
    return {
      code: "missing_key",
      error: message,
      remedy: "Paste the provider's key into the panel."
    };
  }

  if (/timed out/i.test(message)) {
    return {
      code: "timeout",
      error: message,
      remedy: "The provider did not answer in time. It may be slow, or unreachable."
    };
  }

  return {
    code: "request_failed",
    error: message,
    remedy: null
  };
}

/**
 * Test a provider without committing to it.
 *
 * This is what makes the picker honest. It asks the provider one very small
 * question and reports what came back: the model, how long it took, or the
 * exact reason it did not work.
 */
async function probeLlmProvider(providerId, options = {}) {
  const startedAt = Date.now();
  const id = String(providerId || "").trim().toLowerCase();

  let client;
  try {
    client = createLlmClient(id, options);
  } catch (error) {
    const described = describeFailure(error);
    return {
      ok: false,
      provider: id,
      model: options.model || getProviderDescriptor(id, process.env)?.defaultModel || null,
      error: described.error,
      code: described.code,
      remedy: described.remedy
    };
  }

  try {
    const result = await client.complete({
      systemPrompt: "You are a test. Reply with the single word: ready.",
      userPrompt: "Reply with the single word: ready."
    });

    return {
      ok: true,
      provider: id,
      model: client.config?.model || options.model || null,
      latencyMs: Date.now() - startedAt,
      sample: String(result?.message || "").slice(0, 120) || null
    };
  } catch (error) {
    const described = describeFailure(error);

    return {
      ok: false,
      provider: id,
      model: client.config?.model || options.model || null,
      error: described.error,
      code: described.code,
      remedy: described.remedy
    };
  }
}

module.exports = {
  DEFAULT_PROVIDER_ID,
  ENV_SELECTABLE_PROVIDER_IDS,
  PROVIDERS,
  PROVIDER_IDS,
  PROVIDER_KEY_ENV,
  createLlmClient,
  describeFailure,
  getProviderDescriptor,
  listProviders,
  probeLlmProvider,
  providerEnv
};
