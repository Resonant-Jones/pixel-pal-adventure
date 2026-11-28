function parseNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function stripTrailingSlash(value) {
  return value.replace(/\/+$/, "");
}

function getOllamaConfig(env = process.env) {
  // OLLAMA_* only.
  //
  // The OPENAI_* fallbacks here were a leftover from when "OPENAI_" was the
  // generic name for an OpenAI-shaped provider. They are worse here than
  // elsewhere: an OPENAI_MODEL of "gpt-6-luna" would be sent to a local
  // Ollama, which has never heard of it, and an OPENAI_BASE_URL would send
  // the request to OpenAI instead of the machine on the desk.
  const baseUrl = stripTrailingSlash(
    env.OLLAMA_BASE_URL || "http://127.0.0.1:11434/v1"
  );

  return {
    // Ollama does not check authentication, so a placeholder is enough to
    // keep the header well-formed.
    apiKey: env.OLLAMA_API_KEY || "ollama",
    baseUrl,
    model: env.OLLAMA_MODEL || "",
    temperature: parseNumber(env.OLLAMA_TEMPERATURE, 0.6),
    maxTokens: parseNumber(env.OLLAMA_MAX_TOKENS, 220),
    timeoutMs: parseNumber(env.OLLAMA_TIMEOUT_MS, 30000),
    providerLabel: "Ollama"
  };
}

function validateOllamaConfig(config) {
  if (!config.baseUrl) {
    throw new Error("Ollama base URL missing. Set OLLAMA_BASE_URL.");
  }

  if (!config.model) {
    throw new Error("Ollama model missing. Set OLLAMA_MODEL, or paste the model name in the Model panel.");
  }
}

module.exports = {
  getOllamaConfig,
  validateOllamaConfig
};
