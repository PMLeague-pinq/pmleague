export function computeScoreDelta(oldResults, newResults) {
  const playerDiffs = {};
  const teamDiffs = {};

  const normalizeKey = (value) => {
    if (value == null) {
      return "";
    }

    return String(value).trim();
  };

  const normalizePoints = (value) => {
    const numericValue = Number(value ?? 0);
    return Number.isFinite(numericValue) ? numericValue : null;
  };

  const addDelta = (map, key, value) => {
    const normalizedKey = normalizeKey(key);
    if (!normalizedKey) {
      return;
    }

    const numericValue = Number(value ?? 0);
    if (!Number.isFinite(numericValue)) {
      return;
    }

    map[normalizedKey] = (map[normalizedKey] ?? 0) + numericValue;
  };

  const applyResult = (result, sign) => {
    if (!result || typeof result !== "object") {
      return;
    }

    const playerId = normalizeKey(result.playerId);
    const teamId = normalizeKey(result.teamId);
    const points = normalizePoints(result.points);

    if (!playerId && !teamId) {
      return;
    }

    if (playerId) {
      addDelta(playerDiffs, playerId, sign * (points ?? 0));
    }

    if (teamId) {
      addDelta(teamDiffs, teamId, sign * (points ?? 0));
    }
  };

  for (const result of oldResults ?? []) {
    applyResult(result, -1);
  }

  for (const result of newResults ?? []) {
    applyResult(result, 1);
  }

  return {
    players: Object.fromEntries(
      Object.entries(playerDiffs)
        .filter(([, value]) => Number(value) !== 0)
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
    teams: Object.fromEntries(
      Object.entries(teamDiffs)
        .filter(([, value]) => Number(value) !== 0)
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
}
