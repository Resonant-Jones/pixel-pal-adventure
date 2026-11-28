// memory/embeddings/credentials.js
//
// The embedder's keys. A thin wrapper over the shared store, so the
// embedder and the chat model can never write the same file in two
// different shapes.
//
// THE NAMESPACE
//
// Embedder keys are stored under "embedder:<provider>", and the chat
// model's under "chat:<provider>". They are different keys for the same
// company, and one must never silently become the other.
//
// The environment fallbacks are the OLD, un-namespaced variable names —
// OPENAI_API_KEY and friends — because those are what .env has always
// used, and a user who already put OPENAI_API_KEY there has both a
// working embedder and a working model without knowing it.

const {
  CREDENTIALS_FILE,
  credentialFor: readCredentialFor,
  hasStoredCredential: readHasStoredCredential,
  readAll,
  writeAll
} = require("../credentials");

// Which environment variable carries each embedder's key.
const EMBEDDER_KEY_ENV = {
  openai: ["OPENAI_API_KEY"],
  compatible: ["COMPATIBLE_EMBED_API_KEY"],
  minimax: ["MINIMAX_API_KEY"],
  codexify: ["CODEXIFY_API_KEY", "GUARDIAN_API_KEY"]
};

// The namespace. Embedder keys live under "embedder:<provider>", and the
// chat model's under "chat:<provider>" — different keys for the same
// company, so one can never quietly become the other.
const namespace = (providerId) => `embedder:${String(providerId || "").trim().toLowerCase()}`;

/**
 * The key for an embedder, preferring what the user typed over what is in
 * the environment.
 */
function credentialFor(providerId, env = process.env, filePath = CREDENTIALS_FILE) {
  const id = String(providerId || "").trim().toLowerCase();

  return readCredentialFor(namespace(id), env, filePath, EMBEDDER_KEY_ENV[id] || []);
}

function hasStoredCredential(providerId, env = process.env, filePath = CREDENTIALS_FILE) {
  return Boolean(credentialFor(providerId, env, filePath));
}

// The write side has to use the SAME namespace as the read side. It did not,
// once: the read looked under "embedder:openai" and the write under
// "openai", so a key saved by the panel was invisible to the thing that
// read it. Saving a key and never finding it again is the worst possible
// bug in a picker.
function storeCredential(providerId, apiKey, filePath = CREDENTIALS_FILE) {
  return require("../credentials").storeCredential(namespace(providerId), apiKey, filePath);
}

module.exports = {
  CREDENTIALS_FILE,
  EMBEDDER_KEY_ENV,
  credentialFor,
  hasStoredCredential,
  readAll,
  storeCredential,
  writeAll
};
