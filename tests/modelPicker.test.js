const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// The model picker.
//
// The model that thinks was the one thing still stuck in deep settings:
// LLM_PROVIDER in a dotfile, read once at boot, a restart to change. The
// embedder already had a picker that works, and this one follows the same
// three rules for the same reasons:
//
//   1. A provider is always LISTED, even with no key.
//   2. A choice is PROBED before it is believed.
//   3. A choice is REMEMBERED, and survives a restart.
//
// And one rule the embedder does NOT need, which is the important one: a
// broken model choice must not silently change how the companion thinks.

const {
  createLlmClient,
  DEFAULT_PROVIDER_ID,
  ENV_SELECTABLE_PROVIDER_IDS,
  PROVIDER_IDS,
  describeFailure,
  getProviderDescriptor,
  listProviders,
  providerEnv
} = require("../ai/providerRegistry");
const { getOpenAiConfig, validateOpenAiConfig } = require("../config/openai");
const { getGroqConfig } = require("../config/groq");
const { getMiniMaxConfig } = require("../config/minimax");
const { getOllamaConfig } = require("../config/ollama");
const { getVoiceConfig } = require("../voice/voiceConfig");
const { credentialFor, storeCredential, readAll } = require("../memory/credentials");

// The tests must not read the developer's real credentials file. A key
// saved on this machine would otherwise change what the catalogue reports,
// and a test that passes on one machine and fails on another is worse than
// no test at all.
const ISOLATED_CREDENTIALS = path.join(__dirname, "..", ".local", "test-no-credentials.json");

console.log("modelPicker");

// ------------------------------------------------------- the catalogue

function testEveryProviderIsListed() {
  const providers = listProviders({}, { credentialsFile: ISOLATED_CREDENTIALS });

  assert.ok(providers.length >= 5, "the catalogue must not be a short list");

  // A provider is offered if it can be MADE to work by a user — not only if
  // it happens to be configured right now. "OpenAI" is on the list even with
  // no key, because the user can paste one into the panel.
  const openai = providers.find((provider) => provider.id === "openai");
  assert.ok(openai, "OpenAI must be offered");
  assert.equal(openai.needsKey, true, "OpenAI with no key says so");
  assert.equal(openai.configured, false);
  assert.equal(openai.defaultModel, "gpt-6-luna");

  // The local option and "their provider of choice" are both there. The
  // user asked for exactly that shape: openai, their provider of choice, or
  // a local option.
  assert.ok(providers.some((p) => p.local), "a local option must exist");
  assert.ok(
    providers.some((p) => p.id === "compatible"),
    "a 'their provider of choice' option must exist"
  );

  // Every provider states what it is. A blank card is a card nobody can use.
  for (const provider of providers) {
    assert.ok(provider.label, `${provider.id} needs a label`);
    assert.ok(provider.blurb, `${provider.id} needs a blurb`);
    assert.ok(provider.notes, `${provider.id} needs notes`);
    assert.ok(Array.isArray(provider.fields), `${provider.id} needs a field list`);
  }
}

function testTheCatalogueHasNoDuplicates() {
  const ids = listProviders({}, { credentialsFile: ISOLATED_CREDENTIALS }).map((provider) => provider.id);
  assert.equal(new Set(ids).size, ids.length, "a provider id appears twice");
}

// ------------------------------------------- the wire format GPT-6 needs

function testOpenAiUsesTheGpt6WireFormat() {
  const config = getOpenAiConfig({ OPENAI_API_KEY: "sk-test" });

  assert.equal(config.baseUrl, "https://api.openai.com/v1");
  assert.equal(config.model, "gpt-6-luna");

  // `max_tokens` is rejected by the newer models; `max_completion_tokens`
  // is what they accept.
  assert.equal(
    config.tokenField,
    "max_completion_tokens",
    "the newer OpenAI models renamed the output-token field"
  );

  // The default reasoning effort is "medium", which is a pause before every
  // reply. A child in a game is not waiting for that.
  assert.equal(
    config.extraBody.reasoning_effort,
    "none",
    "reasoning must be off, or every reply waits for it"
  );

  // Temperature is omitted unless the user asked for one. A reasoning model
  // can refuse a temperature it does not like, and the error it returns
  // does not explain that.
  assert.equal(config.temperature, null, "temperature is not sent by default");

  const explicit = getOpenAiConfig({ OPENAI_API_KEY: "sk-test", OPENAI_TEMPERATURE: "0.4" });
  assert.equal(explicit.temperature, 0.4, "an explicit temperature is honoured");

  // A blank line in .env is "unset", not zero.
  const blank = getOpenAiConfig({ OPENAI_API_KEY: "sk-test", OPENAI_TEMPERATURE: "" });
  assert.equal(blank.temperature, null, "a blank temperature is unset, not zero");
}

function testDeprecatedOpenAiModelsAreNotOffered() {
  // gpt-4o and gpt-4o-mini are retired on 2027-01-14. Offering them would
  // be offering something that is on its way out.
  const openai = getProviderDescriptor("openai", {});

  assert.ok(
    !/gpt-4o\b/.test(openai.defaultModel),
    "the default must not be a deprecated model"
  );
  assert.ok(
    !/gpt-4o-mini/.test(openai.defaultModel),
    "the default must not be a deprecated model"
  );
}

// ----------------------------------- one provider's key must not leak

function testProvidersDoNotBorrowEachOthersKeys() {
  // This is the bug that adding OpenAI as a provider created.
  //
  // These configs used to fall back to OPENAI_API_KEY and OPENAI_BASE_URL
  // as a generic name. Now that OPENAI_* means OpenAI, a user who sets
  // OPENAI_BASE_URL for ChatGPT would have had Groq and MiniMax posting to
  // OpenAI's endpoint with the wrong model, and an OPENAI_API_KEY would
  // have been sent to Groq.
  const withOpenAi = {
    OPENAI_API_KEY: "sk-openai",
    OPENAI_BASE_URL: "https://api.openai.com/v1",
    OPENAI_MODEL: "gpt-6-luna"
  };

  assert.equal(getGroqConfig(withOpenAi).apiKey, "", "Groq must not borrow the OpenAI key");
  assert.equal(
    getGroqConfig(withOpenAi).baseUrl,
    "https://api.groq.com/openai/v1",
    "Groq must not borrow the OpenAI address"
  );

  assert.equal(getMiniMaxConfig(withOpenAi).apiKey, "", "MiniMax must not borrow the OpenAI key");
  assert.equal(
    getMiniMaxConfig(withOpenAi).baseUrl,
    "https://api.minimax.io/v1",
    "MiniMax must not borrow the OpenAI address"
  );

  assert.equal(getOllamaConfig(withOpenAi).model, "", "Ollama must not borrow the OpenAI model");

  // The voice service talks to MiniMax's speech endpoint. It must not start
  // posting there with an OpenAI address.
  const voice = getVoiceConfig(withOpenAi);
  assert.equal(voice.apiKey, "", "voice must not borrow the OpenAI key");
  assert.equal(
    voice.baseUrl,
    "https://api.minimax.io/v1",
    "voice must not borrow the OpenAI address"
  );

  // And OpenAI still works for OpenAI.
  assert.equal(getOpenAiConfig(withOpenAi).apiKey, "sk-openai");
}

function testAProviderStillUsesItsOwnKey() {
  const env = {
    GROQ_API_KEY: "sk-groq",
    DEEPSEEK_API_KEY: "sk-deepseek",
    MINIMAX_API_KEY: "sk-minimax"
  };

  assert.equal(getGroqConfig(env).apiKey, "sk-groq");
  assert.equal(getMiniMaxConfig(env).apiKey, "sk-minimax");
}

// ------------------------------------------- the credential namespace

function testChatAndEmbedderKeysAreDifferentKeys() {
  const credentialsFile = path.join(__dirname, "..", ".local", "test-model-credentials.json");

  try {
    storeCredential("chat:openai", "sk-chat", credentialsFile);
    storeCredential("embedder:openai", "sk-embedder", credentialsFile);

    const stored = readAll(credentialsFile);

    assert.equal(stored["chat:openai"].apiKey, "sk-chat");
    assert.equal(stored["embedder:openai"].apiKey, "sk-embedder");

    // The same company, two different keys, and neither can become the
    // other by accident.
    assert.equal(
      credentialFor("chat:openai", {}, credentialsFile, ["OPENAI_API_KEY"]),
      "sk-chat"
    );
    assert.equal(
      credentialFor("embedder:openai", {}, credentialsFile, ["OPENAI_API_KEY"]),
      "sk-embedder"
    );
  } finally {
    fs.rmSync(credentialsFile, { force: true });
  }
}

function testALegacyKeyIsNotLost() {
  // A key saved before the namespace existed lives under the bare provider
  // name. It is still the user's, and a layout change must not make it
  // disappear.
  const credentialsFile = path.join(__dirname, "..", ".local", "test-legacy-credentials.json");

  try {
    storeCredential("openai", "sk-legacy-value", credentialsFile);

    // Either role can still find it.
    assert.equal(
      credentialFor("chat:openai", {}, credentialsFile, ["OPENAI_API_KEY"]),
      "sk-legacy-value",
      "a key saved before the namespace existed must still be found"
    );
    assert.equal(
      credentialFor("embedder:openai", {}, credentialsFile, ["OPENAI_API_KEY"]),
      "sk-legacy-value"
    );

    // And the environment still wins over nothing.
    assert.equal(
      credentialFor("chat:groq", { GROQ_API_KEY: "sk-groq-env" }, credentialsFile, ["GROQ_API_KEY"]),
      "sk-groq-env"
    );
  } finally {
    fs.rmSync(credentialsFile, { force: true });
  }
}

function testProviderEnvTargetsTheRightProvider() {
  const credentialsFile = path.join(__dirname, "..", ".local", "test-model-env-credentials.json");

  try {
    storeCredential("chat:openai", "sk-openai-value", credentialsFile);
    storeCredential("chat:deepseek", "sk-deepseek-value", credentialsFile);

    const openaiEnv = providerEnv("openai", { env: {}, credentialsFile });
    assert.equal(openaiEnv.OPENAI_API_KEY, "sk-openai-value");
    assert.equal(openaiEnv.DEEPSEEK_API_KEY, undefined);

    const deepseekEnv = providerEnv("deepseek", { env: {}, credentialsFile });
    assert.equal(deepseekEnv.DEEPSEEK_API_KEY, "sk-deepseek-value");
    assert.equal(deepseekEnv.OPENAI_API_KEY, undefined);
  } finally {
    fs.rmSync(credentialsFile, { force: true });
  }
}

// ------------------------------------------------------ the provider list

function testTheTwoProviderListsAgree() {
  // The manifest reported Groq while DeepSeek served, because the manifest's
  // list and the agent's list were written separately. They are now one.
  const manifest = require("../scripts/loadSettingsManifest");

  assert.deepEqual(
    [...ENV_SELECTABLE_PROVIDER_IDS].sort(),
    [...manifest.SUPPORTED_PROVIDERS].sort(),
    "the settings manifest and the agent must agree on which providers exist"
  );

  assert.equal(manifest.normalizeProvider("deepseek"), "deepseek");
  assert.equal(manifest.normalizeProvider("openai"), "openai");
  assert.equal(manifest.normalizeProvider("nonsense"), DEFAULT_PROVIDER_ID);
  assert.equal(manifest.normalizeProvider(undefined), DEFAULT_PROVIDER_ID);
}

function testTheCompatibleProviderIsNotEnvironmentSelectable() {
  // It needs a base URL and a model name, which the environment path
  // cannot know. It is a picker-only option.
  assert.ok(!ENV_SELECTABLE_PROVIDER_IDS.includes("compatible"));
  assert.ok(PROVIDER_IDS.includes("compatible"));
}

// ---------------------------------------------------------- the failures

function testFailuresAreDescribedInPlainLanguage() {
  const rejected = describeFailure(Object.assign(new Error("OpenAI request failed (401): nope"), { status: 401 }));
  assert.equal(rejected.code, "key_rejected");
  assert.ok(rejected.remedy, "a rejected key needs a remedy");

  const missingModel = describeFailure(Object.assign(new Error("OpenAI request failed (404): no"), { status: 404 }));
  assert.equal(missingModel.code, "unknown_model");

  const limited = describeFailure(Object.assign(new Error("x (429): slow down"), { status: 429 }));
  assert.equal(limited.code, "rate_limited");

  const timedOut = describeFailure(new Error("OpenAI request timed out after 30000ms"));
  assert.equal(timedOut.code, "timeout");

  const noKey = describeFailure(new Error("OpenAI API key missing. Set OPENAI_API_KEY."));
  assert.equal(noKey.code, "missing_key");
}

// -------------------------------------------------------- the client build

function testBuildingAProviderWithNoKeyFailsLoudly() {
  assert.throws(
    () => createLlmClient("openai", { env: {}, credentialsFile: ISOLATED_CREDENTIALS }),
    /API key missing/i,
    "a provider with no key must say so, not build a broken client"
  );
}

function testBuildingTheCompatibleProviderNeedsAnAddress() {
  assert.throws(
    () => createLlmClient("compatible", { env: {}, credentialsFile: ISOLATED_CREDENTIALS }),
    /base URL/i,
    "the compatible provider needs an address"
  );

  assert.throws(
    () =>
      createLlmClient("compatible", {
        env: {},
        credentialsFile: ISOLATED_CREDENTIALS,
        apiKey: "sk-x",
        baseUrl: "https://x.example/v1"
      }),
    /model/i,
    "the compatible provider needs a model"
  );
}

function testAnUnknownProviderIsRejected() {
  assert.throws(
    () => createLlmClient("nonsense", { env: {}, credentialsFile: ISOLATED_CREDENTIALS }),
    /Unknown model provider/i
  );
}

function testTheOpenAiClientUsesTheGpt6Model() {
  const client = createLlmClient("openai", {
    env: { OPENAI_API_KEY: "sk-test" },
    credentialsFile: ISOLATED_CREDENTIALS
  });

  assert.equal(client.config.model, "gpt-6-luna");
  assert.equal(client.config.baseUrl, "https://api.openai.com/v1");
  assert.equal(client.config.tokenField, "max_completion_tokens");
  assert.equal(client.config.extraBody.reasoning_effort, "none");
}

function testValidateOpenAiConfig() {
  assert.throws(() => validateOpenAiConfig({ apiKey: "", baseUrl: "x", model: "y" }), /key missing/i);
  assert.throws(() => validateOpenAiConfig({ apiKey: "k", baseUrl: "", model: "y" }), /base URL/i);
  assert.throws(() => validateOpenAiConfig({ apiKey: "k", baseUrl: "x", model: "" }), /model missing/i);
}

(async () => {
  testEveryProviderIsListed();
  testTheCatalogueHasNoDuplicates();
  testOpenAiUsesTheGpt6WireFormat();
  testDeprecatedOpenAiModelsAreNotOffered();
  testProvidersDoNotBorrowEachOthersKeys();
  testAProviderStillUsesItsOwnKey();
  testChatAndEmbedderKeysAreDifferentKeys();
  testALegacyKeyIsNotLost();
  testProviderEnvTargetsTheRightProvider();
  testTheTwoProviderListsAgree();
  testTheCompatibleProviderIsNotEnvironmentSelectable();
  testFailuresAreDescribedInPlainLanguage();
  testBuildingAProviderWithNoKeyFailsLoudly();
  testBuildingTheCompatibleProviderNeedsAnAddress();
  testAnUnknownProviderIsRejected();
  testTheOpenAiClientUsesTheGpt6Model();
  testValidateOpenAiConfig();

  console.log("  all model picker tests passed");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
