const { getStatementRows } = require("./surrealClient");

function distanceBetween(left, right) {
  const dx = Number(left.x) - Number(right.x);
  const dy = Number(left.y) - Number(right.y);
  const dz = Number(left.z) - Number(right.z);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

class EventStore {
  constructor(client) {
    this.client = client;
  }

  async recordEvent({
    threadId,
    worldId = null,
    sessionId = null,
    type,
    description,
    location = null,
    actor = "system",
    snapshot = null,
    metadata = {},
    timestamp = new Date().toISOString()
  }) {
    const event = {
      thread_id: threadId,
      world_id: worldId,
      session_id: sessionId,
      type,
      description,
      location,
      actor,
      snapshot,
      metadata,
      timestamp
    };

    const [created] = await this.client.query(
      "CREATE events CONTENT $event RETURN AFTER;",
      { event }
    );

    return getStatementRows(created)[0] || event;
  }

  // The recent events for a thread, newest last.
  //
  // A TYPE FILTER HAS TO BE AN EQUALITY, NOT `INSIDE`.
  //
  // `type INSIDE $types` does not use the index
  // events_world_type_timestamp(world_id, type, timestamp), so the planner
  // falls back to scanning every event row — 1.09 million of them — and
  // the read does not come back for minutes. It is called on EVERY turn,
  // because the context builder asks for the recent reflex events, so
  // Guardian's replies were taking minutes to arrive.
  //
  // Measured against the live database on 2026-11-28:
  //
  //   type INSIDE $types           -> timed out at 20s
  //   type INSIDE ["literal"]      -> timed out at 20s   (it is INSIDE itself)
  //   type IN $types               -> timed out at 20s
  //   (type = $t0 OR type = $t1)   -> timed out at 15s   (an OR group too)
  //   type = $type                 -> 96ms
  //
  // So: one equality per type, one query per type, merged here. The
  // semantics are identical and the index is used.
  async getRecentEvents(threadId, limit = 6, options = {}) {
    if (!threadId || limit <= 0) {
      return [];
    }

    const types = Array.isArray(options.types) ? options.types.filter(Boolean) : [];
    const batches = [];

    for (const type of types.length ? types : [null]) {
      const rows = await this.#queryRecentEvents(threadId, limit, options, type);
      batches.push(...rows);
    }

    if (!types.length) {
      // One query, newest first from the database, oldest first for the
      // caller — which is the order a prompt wants.
      return batches.slice().reverse();
    }

    // Merged across several types: newest last, like the single-type path.
    return batches
      .sort((left, right) =>
        String(left.timestamp || "").localeCompare(String(right.timestamp || ""))
      )
      .slice(-limit);
  }

  async #queryRecentEvents(threadId, limit, options, type) {
    const filters = ["thread_id = $threadId"];
    const parameters = {
      threadId,
      limit
    };

    if (options.worldId) {
      filters.push("world_id = $worldId");
      parameters.worldId = options.worldId;
    }

    if (type) {
      filters.push("type = $type");
      parameters.type = type;
    }

    const [selected] = await this.client.query(
      `SELECT * FROM events WHERE ${filters.join(" AND ")} ORDER BY timestamp DESC LIMIT $limit;`,
      parameters
    );

    return getStatementRows(selected);
  }

  async getRecentAdventureSummaries(threadId, limit = 3, options = {}) {
    if (!threadId || limit <= 0) {
      return [];
    }

    const parameters = {
      threadId,
      limit
    };
    const filters = ['thread_id = $threadId', 'type = "adventure_summary"'];

    if (options.worldId) {
      filters.push("world_id = $worldId");
      parameters.worldId = options.worldId;
    }

    const [selected] = await this.client.query(
      `SELECT * FROM events WHERE ${filters.join(" AND ")} ORDER BY timestamp DESC LIMIT $limit;`,
      parameters
    );

    return getStatementRows(selected).slice().reverse();
  }

  async getLatestAdventureSummary(threadId, options = {}) {
    if (!threadId) {
      return null;
    }

    const parameters = {
      threadId
    };
    const filters = ['thread_id = $threadId', 'type = "adventure_summary"'];

    if (options.worldId) {
      filters.push("world_id = $worldId");
      parameters.worldId = options.worldId;
    }

    const [selected] = await this.client.query(
      `SELECT * FROM events WHERE ${filters.join(" AND ")} ORDER BY timestamp DESC LIMIT 1;`,
      parameters
    );

    return getStatementRows(selected)[0] || null;
  }

  async getRecentReflexEvents(threadId, limit = 6, options = {}) {
    return this.getRecentEvents(threadId, limit, {
      ...options,
      types: ["reflex_triggered"]
    });
  }

  async findNearbyMemoryHints(worldId, location, radius = 24, limit = 3) {
    if (!worldId || !location) {
      return [];
    }

    // One equality per type — the same rule as getRecentEvents.
    //
    // `type INSIDE ["named_location", "discovery", "structure_build"]` was
    // measured at 13321ms against the live database, where the equivalent
    // equality took 27ms. Nearly five hundred times the cost, for a read
    // that happens while the companion is looking for places it has been.
    const types = ["named_location", "discovery", "structure_build"];
    const batches = [];

    for (const type of types) {
      const [selected] = await this.client.query(
        "SELECT * FROM events WHERE world_id = $worldId AND type = $type ORDER BY timestamp DESC LIMIT $limit;",
        {
          worldId,
          type,
          limit: 100
        }
      );

      batches.push(...getStatementRows(selected));
    }

    // The original took the 100 most recent across all three types, so
    // that is what this takes too.
    const events = batches
      .sort((left, right) =>
        String(right.timestamp || "").localeCompare(String(left.timestamp || ""))
      )
      .slice(0, 100);

    return events
      .filter((event) => event.location && ["x", "y", "z"].every((key) => Number.isFinite(Number(event.location[key]))))
      .map((event) => ({
        ...event,
        distance: distanceBetween(event.location, location)
      }))
      .filter((event) => event.distance <= radius)
      .sort((left, right) => left.distance - right.distance)
      .slice(0, limit);
  }
}

module.exports = {
  EventStore
};
