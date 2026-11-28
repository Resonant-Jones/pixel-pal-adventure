// memory/credentials.js
//
// Where an API key lives.
//
// WHY IT IS NOT IN .env
//
// A key typed into a panel belongs in a file the user never has to open. A
// key typed into the panel is written here instead, and the file is never
// committed: it lives under `.local/`, which is already ignored.
//
// WHY IT IS NOT IN THE DATABASE
//
// The database holds memories, not secrets. A key that has to be readable
// by the agent and the companion app, but that neither of them should be
// able to leak into a memory dump, belongs in a file with tight
// permissions rather than in a table.
//
// KEYS ARE NAMESPACED BY WHAT THEY ARE FOR
//
// "openai" means two different keys: one for the embedder, one for the
// model that thinks. They are stored under "embedder:openai" and
// "chat:openai", so switching the embedder cannot quietly change the
// brain, and a key saved for one never silently becomes the other.
//
// WHAT ELSE IS HERE
//
// The key is stored per provider, so switching between OpenAI and a local
// model does not lose the one you are not currently using.

const fs = require("node:fs");
const path = require("node:path");

const CREDENTIALS_FILE = path.resolve(__dirname, "..", ".local", "credentials.json");

function ensureDirectory(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function readAll(filePath = CREDENTIALS_FILE) {
  try {
    if (!fs.existsSync(filePath)) {
      return {};
    }

    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    // A corrupt credentials file must not stop the agent from starting. The
    // worst case is that the user types the key again.
    return {};
  }
}

function writeAll(credentials, filePath = CREDENTIALS_FILE) {
  ensureDirectory(filePath);
  fs.writeFileSync(filePath, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });

  // writeFile only applies mode when it creates the file, so set it again.
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Best effort. The directory is already inside the project.
  }

  return credentials;
}

// KEYS SAVED BEFORE THE NAMESPACE EXISTED
//
// "openai" was once the generic name for an OpenAI-shaped provider, and it
// is where every key used to be filed — for the embedder and for anything
// else. Those keys are still on disk, and they are still the user's.
//
// So a namespaced lookup falls back to the bare provider name when there
// is one. That fallback is what stops a key the user typed yesterday from
// vanishing today because the storage layout changed underneath it.
//
// The bare name is a fallback, not a namespace: it is never written to
// any more, and it is only read for the providers that used to live there.
const LEGACY_BARE_IDS = new Set(["openai"]);

/**
 * The key for a provider, preferring what the user typed over what is in
 * the environment.
 *
 * `envNames` is the list of environment variables that could carry this
 * provider's key. It is passed in rather than looked up here, because the
 * embedder and the chat model use different variable names for the same
 * company — and because "which variable carries the key" belongs to the
 * registry that knows the provider, not to the store that knows about
 * files.
 */
function credentialFor(providerId, env = process.env, filePath = CREDENTIALS_FILE, envNames = []) {
  const id = String(providerId || "").trim().toLowerCase();
  const stored = readAll(filePath);

  const fromStore = stored?.[id]?.apiKey;
  if (fromStore) {
    return String(fromStore);
  }

  // The pre-namespace filing. "chat:openai" falls back to "openai", and so
  // does "embedder:openai" — the same key, available to whichever role
  // asks for it first.
  const bare = id.includes(":") ? id.split(":").pop() : id;
  if (LEGACY_BARE_IDS.has(bare)) {
    const fromLegacy = stored?.[bare]?.apiKey;
    if (fromLegacy) {
      return String(fromLegacy);
    }
  }

  for (const name of envNames) {
    const value = String(env[name] || "").trim();
    if (value) {
      return value;
    }
  }

  return "";
}

function storeCredential(providerId, apiKey, filePath = CREDENTIALS_FILE) {
  const id = String(providerId || "").trim().toLowerCase();

  if (!id) {
    return readAll(filePath);
  }

  const credentials = readAll(filePath);

  if (apiKey === null || apiKey === undefined || String(apiKey).trim() === "") {
    delete credentials[id];
  } else {
    credentials[id] = {
      apiKey: String(apiKey).trim(),
      updated_at: new Date().toISOString()
    };
  }

  return writeAll(credentials, filePath);
}

function hasStoredCredential(providerId, env = process.env, filePath = CREDENTIALS_FILE, envNames = []) {
  return Boolean(credentialFor(providerId, env, filePath, envNames));
}

module.exports = {
  CREDENTIALS_FILE,
  credentialFor,
  hasStoredCredential,
  readAll,
  storeCredential,
  writeAll
};
