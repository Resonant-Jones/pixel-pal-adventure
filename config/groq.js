function parseNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function stripTrailingSlash(value) {
  return value.replace(/\/+$/, "");
}

function getGroqConfig(env = process.env) {
  // GROQ_* only.
  //
  // These used to fall back to OPENAI_* as well, back when "OPENAI_" was
  // this codebase's generic name for an OpenAI-shaped provider. Now that
  // OpenAI is a provider of its own, that fallback is a trap: a user who
  // sets OPENAI_BASE_URL for ChatGPT would have Groq posting to OpenAI's
  // endpoint with a Groq model name, and a user who sets OPENAI_API_KEY
  // would have Groq answering with an OpenAI key. Both fail in ways that
  // look like the provider is broken rather than misconfigured.
  const baseUrl = stripTrailingSlash(
    env.GROQ_BASE_URL || "https://api.groq.com/openai/v1"
  );

  return {
    apiKey: env.GROQ_API_KEY || "",
    baseUrl,
    model: env.GROQ_MODEL || "qwen/qwen3-32b",
    temperature: parseNumber(env.GROQ_TEMPERATURE, 0.6),
    maxTokens: parseNumber(env.GROQ_MAX_TOKENS, 220),
    timeoutMs: parseNumber(env.GROQ_TIMEOUT_MS, 30000),
    providerLabel: "Groq"
  };
}

function validateGroqConfig(config) {
  if (!config.apiKey) {
    throw new Error("Groq API key missing. Set GROQ_API_KEY, or paste one into the Model panel.");
  }

  if (!config.baseUrl) {
    throw new Error("Groq base URL missing. Set GROQ_BASE_URL.");
  }

  if (!config.model) {
    throw new Error("Groq model missing. Set GROQ_MODEL.");
  }
}

module.exports = {
  getGroqConfig,
  validateGroqConfig
};
