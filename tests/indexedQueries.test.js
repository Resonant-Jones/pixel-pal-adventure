const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// THE INDEX RULE
//
// A query whose selective predicates are all `INSIDE [...]` does not use an
// index. It scans.
//
// On 2026-11-28 Guardian's replies stopped arriving, and the cause was
// three reads in the hot path. Measured against the live database:
//
//   events: type INSIDE $types          -> timed out at 20s   (1.09M rows)
//   events: type INSIDE ["literal"]     -> 13321ms
//   jobs:   type INSIDE AND status INSIDE -> 5740ms         (42,420 rows)
//
//   events: type = $type                -> 96ms
//   jobs:   type = $t0 AND status = $s0 -> 44ms
//
// One of those queries is the build worker's poll, and the worker polls it
// every SECOND — so the build lane was spending almost six seconds per
// second scanning the jobs table, which is a large part of why everything
// else was hitting transaction conflicts.
//
// The fix everywhere: an EQUALITY per value, one query per value, merged
// in JavaScript. Same rows, same order, a hundredth of the cost.
//
// This test pins the rule so it cannot creep back in.

const { EventStore } = require("../memory/eventStore");
const { JobStore } = require("../memory/jobStore");

console.log("indexedQueries");

// A fake client that records every statement it is handed.
function recordingClient(rows = []) {
  const calls = [];

  return {
    calls,
    async query(statement, parameters) {
      calls.push({ statement, parameters });
      return [[rows]];
    }
  };
}

// The code, with the comments stripped — these files EXPLAIN the bug in
// prose, and the prose mentions INSIDE on purpose.
function codeOf(relativePath) {
  return fs
    .readFileSync(path.join(__dirname, "..", relativePath), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

function assertIndexed(statement, parameters, label) {
  assert.ok(
    !/INSIDE/i.test(statement),
    `${label}: INSIDE does not use an index — it scans`
  );
  assert.ok(
    !/\bIN\s+\$/i.test(statement),
    `${label}: IN does not use an index either`
  );
}

async function testTheEventStoreTypeFilterIsAnEquality() {
  const client = recordingClient([]);
  const store = new EventStore(client);

  await store.getRecentEvents("thread-1", 6, {
    worldId: "world-1",
    types: ["reflex_triggered"]
  });

  assertIndexed(client.calls[0].statement, client.calls[0].parameters, "getRecentEvents");
  assert.match(client.calls[0].statement, /type\s*=\s*\$/);
  assert.equal(client.calls[0].parameters.type, "reflex_triggered");
}

async function testTheMemoryHintsQueryIsAnEquality() {
  const client = recordingClient([]);
  const store = new EventStore(client);

  await store.findNearbyMemoryHints("world-1", { x: 0, y: 0, z: 0 }, 24, 3);

  assert.ok(client.calls.length >= 1);
  for (const call of client.calls) {
    assertIndexed(call.statement, call.parameters, "findNearbyMemoryHints");
    assert.match(call.statement, /type\s*=\s*\$/);
  }
}

async function testTheBuildJobPollIsAnEquality() {
  const client = recordingClient([]);
  const store = new JobStore(client);

  await store.getNextBuildJob("world-1");

  assert.ok(client.calls.length >= 1, "the build job poll must query");
  for (const call of client.calls) {
    assertIndexed(call.statement, call.parameters, "getNextBuildJob");
    assert.match(call.statement, /type\s*=\s*\$/);
    assert.match(call.statement, /status\s*=\s*\$/);
  }
}

async function testTheActiveBuildJobQueryIsAnEquality() {
  const client = recordingClient([]);
  const store = new JobStore(client);

  await store.getActiveBuildJob("world-1");

  assert.ok(client.calls.length >= 1);
  for (const call of client.calls) {
    assertIndexed(call.statement, call.parameters, "getActiveBuildJob");
    assert.match(call.statement, /type\s*=\s*\$/);
    assert.match(call.statement, /status\s*=\s*\$/);
  }
}

// The rule, stated precisely:
//
//   INSIDE is only safe when the SAME statement also has an equality on an
//   indexed column — because that equality is what gives the planner
//   something to use.
//
//   The reflex job poll is the example of it being fine:
//
//     WHERE world_id = $worldId AND status = "pending"
//       AND type INSIDE ["reflex_warning", ...]
//
//   It has `status = "pending"`, so the jobs index
//   (world_id, status, created_at) is used and the type list is a cheap
//   filter on top. Measured at 33ms.
//
//   The build job poll had NEITHER:
//
//     WHERE world_id = $worldId AND type INSIDE [...] AND status INSIDE [...]
//
//   so the planner had nothing to use and scanned every job in the world.
//   Measured at 5740ms, every second.
//
// So the rule is not "never use INSIDE". It is "never let INSIDE be the only
// selective predicate".
function testInsideIsNeverTheOnlySelectivePredicate() {
  for (const file of ["memory/eventStore.js", "memory/jobStore.js"]) {
    const code = codeOf(file);

    const statements = code.match(/SELECT[^;]*;/gi) || [];

    for (const statement of statements) {
      const filtersTypeWithInside = /type\s+INSIDE/i.test(statement);
      const filtersStatusWithInside = /status\s+INSIDE/i.test(statement);

      if (!filtersTypeWithInside && !filtersStatusWithInside) {
        continue;
      }

      const hasAnEquality =
        /type\s*=\s*(\$|"|')/.test(statement) || /status\s*=\s*(\$|"|')/.test(statement);

      assert.ok(
        hasAnEquality,
        `${file}: a statement filters with INSIDE and has no equality for the planner to use — ` +
          "it will scan the whole table"
      );
    }
  }
}

(async () => {
  await testTheEventStoreTypeFilterIsAnEquality();
  await testTheMemoryHintsQueryIsAnEquality();
  await testTheBuildJobPollIsAnEquality();
  await testTheActiveBuildJobQueryIsAnEquality();
  testInsideIsNeverTheOnlySelectivePredicate();

  console.log("  all indexed query tests passed");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
