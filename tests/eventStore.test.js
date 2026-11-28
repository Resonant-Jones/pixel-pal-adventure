const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// The event store's recent-events read.
//
// THIS TEST EXISTS FOR A BUG MEASURED LIVE
//
// On 2026-11-28 Guardian's replies stopped arriving. The cause was not
// the model, the world, or the network: every turn reads the recent reflex
// events to build its context, and that read was
//
//   SELECT * FROM events WHERE ... AND type INSIDE $types ORDER BY timestamp DESC LIMIT $limit
//
// `INSIDE` does not use the index events_world_type_timestamp(world_id,
// type, timestamp), so the planner scanned every event row. Measured
// against the live database, which held 1.09 million of them:
//
//   type INSIDE $types           -> timed out at 20s
//   type INSIDE ["literal"]      -> timed out at 20s   (it is INSIDE itself)
//   type IN $types               -> timed out at 20s
//   (type = $t0 OR type = $t1)   -> timed out at 15s   (an OR group too)
//   type = $type                 -> 96ms
//
// One unread context query per turn meant the turn never finished.

const { EventStore } = require("../memory/eventStore");

console.log("eventStore");

// A fake client that records the statement it was given.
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

async function testTheTypeFilterIsAnEquality() {
  const client = recordingClient([{ timestamp: "2026-01-01T00:00:00Z" }]);
  const store = new EventStore(client);

  await store.getRecentEvents("thread-1", 6, {
    worldId: "world-1",
    types: ["reflex_triggered"]
  });

  const call = client.calls[0];

  assert.ok(call, "the store must query");
  assert.ok(
    !/INSIDE/i.test(call.statement),
    "INSIDE does not use the type index — it scans every event row"
  );
  assert.ok(
    !/\bIN\s+\$/i.test(call.statement),
    "IN does not use the type index either"
  );
  assert.ok(
    /type\s*=\s*\$/.test(call.statement),
    "the type filter must be an equality, which is what the index serves"
  );
  assert.equal(
    call.parameters.type,
    "reflex_triggered",
    "the type is a bound parameter, not a string pasted into the query"
  );
}

async function testNoTypeFilterHasNoTypeCondition() {
  const client = recordingClient([]);
  const store = new EventStore(client);

  await store.getRecentEvents("thread-1", 6, { worldId: "world-1" });

  const call = client.calls[0];

  assert.ok(
    !/type\s*=/.test(call.statement),
    "a read with no type filter must not filter on type"
  );
  assert.equal(call.parameters.type, undefined);
}

async function testSeveralTypesBecomeSeveralIndexedQueries() {
  const client = recordingClient([]);
  const store = new EventStore(client);

  await store.getRecentEvents("thread-1", 6, {
    worldId: "world-1",
    types: ["reflex_triggered", "adventure_summary"]
  });

  assert.equal(
    client.calls.length,
    2,
    "each type gets its own query, because only a single equality is indexed"
  );

  for (const call of client.calls) {
    assert.ok(/type\s*=\s*\$/.test(call.statement));
    assert.ok(!/INSIDE/i.test(call.statement));
  }

  assert.deepEqual(
    client.calls.map((call) => call.parameters.type),
    ["reflex_triggered", "adventure_summary"]
  );
}

async function testTheRowsAreOrderedOldestFirst() {
  // The database answers newest first, and the store reverses it for the
  // caller.
  const client = recordingClient([
    { timestamp: "2026-01-03T00:00:00Z" },
    { timestamp: "2026-01-02T00:00:00Z" },
    { timestamp: "2026-01-01T00:00:00Z" }
  ]);

  const store = new EventStore(client);
  const rows = await store.getRecentEvents("thread-1", 6, { worldId: "world-1" });

  // The database answers newest-first; a prompt wants oldest-first, so the
  // newest event is last.
  assert.equal(rows[0].timestamp, "2026-01-01T00:00:00Z", "oldest first");
  assert.equal(rows[rows.length - 1].timestamp, "2026-01-03T00:00:00Z", "newest last");
}

async function testMergedTypesAreSortedAndCapped() {
  const client = {
    calls: [],
    async query(statement, parameters) {
      this.calls.push({ statement, parameters });
      if (parameters.type === "reflex_triggered") {
        return [[{ timestamp: "2026-01-05T00:00:00Z", type: "reflex_triggered" }]];
      }
      return [[{ timestamp: "2026-01-01T00:00:00Z", type: "adventure_summary" }]];
    }
  };

  const store = new EventStore(client);
  const rows = await store.getRecentEvents("thread-1", 6, {
    worldId: "world-1",
    types: ["reflex_triggered", "adventure_summary"]
  });

  assert.equal(rows.length, 2);
  assert.equal(rows[0].timestamp, "2026-01-01T00:00:00Z", "oldest first");
  assert.equal(rows[1].timestamp, "2026-01-05T00:00:00Z", "newest last");
}

function testTheSourceDoesNotRegressToInside() {
  // The behavioural tests above would still pass if someone changed the
  // query to a form that works but is slow. This one pins the shape.
  const source = fs.readFileSync(
    path.join(__dirname, "..", "memory", "eventStore.js"),
    "utf8"
  );

  // Strip the comments first: this file EXPLAINS the bug in prose, and the
  // prose mentions INSIDE on purpose.
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

  assert.ok(
    !/type INSIDE/i.test(code),
    "the event store must not filter types with INSIDE — it defeats the index"
  );
}

(async () => {
  await testTheTypeFilterIsAnEquality();
  await testNoTypeFilterHasNoTypeCondition();
  await testSeveralTypesBecomeSeveralIndexedQueries();
  await testTheRowsAreOrderedOldestFirst();
  await testMergedTypesAreSortedAndCapped();
  testTheSourceDoesNotRegressToInside();

  console.log("  all event store tests passed");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
