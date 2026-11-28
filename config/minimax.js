function parseNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function stripTrailingSlash(value) {
  return value.replace(/\/+$/, "");
}

function getMiniMaxConfig(env = process.env) {
  // MINIMAX_* only.
  //
  // The OPENAI_* fallbacks here were a leftover from when "OPENAI_" was the
  // generic name for an OpenAI-shaped provider. Now that OpenAI is a
  // provider of its own, an OPENAI_API_KEY would be sent to MiniMax's
  // endpoint and an OPENAI_BASE_URL would send MiniMax's request to
  // OpenAI. Both fail in a way that looks like a broken provider.
  const baseUrl = stripTrailingSlash(
    env.MINIMAX_BASE_URL || "https://api.minimax.io/v1"
  );

  return {
    apiKey: env.MINIMAX_API_KEY || "",
    baseUrl,
    model: env.MINIMAX_MODEL || "MiniMax-M2.5",
    temperature: parseNumber(env.MINIMAX_TEMPERATURE, 0.6),
    maxTokens: parseNumber(env.MINIMAX_MAX_TOKENS, 220),
    timeoutMs: parseNumber(env.MINIMAX_TIMEOUT_MS, 30000),
    providerLabel: "MiniMax"
  };
}

function validateMiniMaxConfig(config) {
  if (!config.apiKey) {
    throw new Error(
      "MiniMax API key missing. Set MINIMAX_API_KEY, or paste one into the Model panel."
    );
  }

  if (!config.baseUrl) {
    throw new Error("MiniMax base URL missing. Set MINIMAX_BASE_URL.");
  }
}

module.exports = {
  getMiniMaxConfig,
  validateMiniMaxConfig
};
