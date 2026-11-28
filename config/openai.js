// config/openai.js
//
// OpenAI (ChatGPT) as the model that thinks.
//
// OpenAI is OpenAI-compatible, so it reuses the same chat/completions client
// as the other OpenAI-shaped providers. What it does NOT share is the wire
// format of the older ones, and those differences are not cosmetic.
//
// THE MODEL
//
// The default is gpt-6-luna, at $0.1 / $0.5 per million tokens.
//
// That default is about LATENCY, not cost. In-game chat is one or two
// sentences, and a child waiting on a reply does not want to wait for a
// frontier model to think. DeepSeek is on `deepseek-flash` for exactly the
// same reason — its own comment says "a turn must land in under a second".
// Luna is OpenAI's most efficient family, built for high-volume, focused
// tasks.
//
// gpt-4o and gpt-4o-mini are the names most people reach for, and they are
// both DEPRECATED — OpenAI retires them on 2027-01-14. They are not
// offered here on purpose.
//
// THE WIRE FORMAT IS DIFFERENT, AND IT BITES
//
// Three things changed for the GPT-5/GPT-6 generation, and all three
// produce a confusing error if you get them wrong:
//
//   1. `max_tokens` became `max_completion_tokens`. The old name is
//      rejected by the newer models.
//   2. `temperature` is not always accepted. A reasoning model can refuse
//      a temperature other than its default, and an error about
//      "unsupported_value" says nothing useful to the person reading it.
//      So temperature is OMITTED unless the user explicitly asks for one.
//   3. `reasoning_effort` defaults to "medium". On a Chat Completions
//      request that is the difference between a reply that lands in a
//      moment and one that lands after a pause, and OpenAI's own model
//      page says Chat Completions supports function calling ONLY with
//      `reasoning_effort` set to "none".
//
//      So "none" is the default here, for the same reason the rest of this
//      codebase prefers the cheap fast model: a child is waiting.

function parseNumber(value, fallback) {
  // An empty string is "unset", not zero. `Number("")` is 0 and would
  // otherwise silently pin temperature to 0 (fully deterministic, dull) or
  // maxTokens to 0 (no output at all) whenever a .env line is left blank.
  if (value === undefined || value === null || String(value).trim() === "") {
    return fallback;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function stripTrailingSlash(value) {
  return value.replace(/\/+$/, "");
}

function getOpenAiConfig(env = process.env) {
  const baseUrl = stripTrailingSlash(env.OPENAI_BASE_URL || "https://api.openai.com/v1");

  // Temperature is null unless the user asked for one. See the note above:
  // a reasoning model can refuse a temperature it does not like, and the
  // error it returns does not explain that.
  const explicitTemperature = parseNumber(env.OPENAI_TEMPERATURE, null);

  return {
    apiKey: env.OPENAI_API_KEY || "",
    baseUrl,
    model: env.OPENAI_MODEL || "gpt-6-luna",
    temperature: explicitTemperature,
    // In-game chat is one or two sentences; anything more is wasted spend.
    maxTokens: parseNumber(env.OPENAI_MAX_TOKENS, 600),
    timeoutMs: parseNumber(env.OPENAI_TIMEOUT_MS, 30000),
    providerLabel: "OpenAI",
    // The newer models renamed the output-token field.
    tokenField: "max_completion_tokens",
    extraBody: {
      // "none" is the only setting Chat Completions supports function
      // calling with, and it is also the only one that answers at the speed
      // a child in a game expects. See the note at the top of this file.
      reasoning_effort: String(env.OPENAI_REASONING_EFFORT || "none").toLowerCase()
    }
  };
}

function validateOpenAiConfig(config) {
  if (!config.apiKey) {
    throw new Error("OpenAI API key missing. Set OPENAI_API_KEY, or paste one into the Model panel.");
  }

  if (!config.baseUrl) {
    throw new Error("OpenAI base URL missing. Set OPENAI_BASE_URL.");
  }

  if (!config.model) {
    throw new Error("OpenAI model missing. Set OPENAI_MODEL.");
  }
}

module.exports = {
  getOpenAiConfig,
  validateOpenAiConfig
};
