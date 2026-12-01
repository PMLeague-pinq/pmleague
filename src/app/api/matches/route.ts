import { NextResponse } from "next/server";
import { MatchStatus, Prisma, PrismaClient } from "@prisma/client";
import { computeScoreDelta } from "@/lib/score-adjustment";

export const dynamic = "force-dynamic";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };
const prisma = globalForPrisma.prisma ?? new PrismaClient();
if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

const TX_OPTIONS = {
  maxWait: 5000,
  timeout: 15000,
};

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;
const VALID_MATCH_STATUSES = new Set<string>(Object.values(MatchStatus));

class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

type NormalizedResult = {
  teamId: string;
  playerId: string;
  rawScore: number;
  points: number;
};

type LockedTeam = {
  id: string;
  isPostSeason: boolean;
};

type LockedPlayer = {
  id: string;
  teamId: string;
  isPostSeason: boolean;
};

type MatchWithResults = Prisma.MatchGetPayload<{
  include: {
    results: {
      include: {
        player: {
          include: { team: true };
        };
      };
    };
  };
}>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidMatchStatus(value: string): value is MatchStatus {
  return VALID_MATCH_STATUSES.has(value);
}

async function parseJsonObject(req: Request): Promise<Record<string, unknown>> {
  let payload: unknown;

  try {
    payload = await req.json();
  } catch {
    throw new ApiError("リクエストの形式が不正です", 400);
  }

  if (!isPlainObject(payload)) {
    throw new ApiError("リクエストの形式が不正です", 400);
  }

  return payload;
}

function isInvalidNumericInput(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    value === "" ||
    typeof value === "boolean" ||
    typeof value === "object"
  );
}

function normalizeResult(res: unknown): NormalizedResult {
  if (!isPlainObject(res)) {
    throw new ApiError("成績データが不正です", 400);
  }

  const teamId = typeof res.teamId === "string" ? res.teamId.trim() : "";
  const playerId = typeof res.playerId === "string" ? res.playerId.trim() : "";

  if (!teamId || !playerId) {
    throw new ApiError("チームまたは選手が選択されていません", 400);
  }

  if (isInvalidNumericInput(res.rawScore) || isInvalidNumericInput(res.points)) {
    throw new ApiError("素点またはポイントが数値ではありません", 400);
  }

  const rawScore = Number(res.rawScore);
  const points = Number(res.points);

  if (!Number.isFinite(rawScore) || !Number.isFinite(points)) {
    throw new ApiError("素点またはポイントが数値ではありません", 400);
  }

  if (!Number.isInteger(rawScore)) {
    throw new ApiError("素点は整数で入力してください", 400);
  }

  if (rawScore < INT32_MIN || rawScore > INT32_MAX) {
    throw new ApiError("素点が有効な整数の範囲外です", 400);
  }

  return {
    teamId,
    playerId,
    rawScore,
    points,
  };
}

function validateAndNormalizeResults(results: unknown): NormalizedResult[] {
  if (!Array.isArray(results) || results.length === 0) {
    throw new ApiError("成績データがありません", 400);
  }

  const normalizedResults = results.map(normalizeResult);

  if (normalizedResults.length !== 4) {
    throw new ApiError("4人分の成績を入力してください", 400);
  }

  const uniquePlayerIds = new Set(normalizedResults.map((res) => res.playerId));
  if (uniquePlayerIds.size !== normalizedResults.length) {
    throw new ApiError("同じ選手を複数回選択することはできません", 400);
  }

  return normalizedResults;
}

function normalizeDeltaAmount(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const rounded = Math.round(num * 1000) / 1000;
  return rounded === 0 ? 0 : rounded;
}

function sortRankedResults<T extends { points: number; rawScore: number; playerId: string }>(results: T[]) {
  return [...results]
    .map((res, index) => ({ ...res, originalIndex: index }))
    .sort((a, b) => {
      if (b.points !== a.points) {
        return b.points - a.points;
      }

      if (b.rawScore !== a.rawScore) {
        return b.rawScore - a.rawScore;
      }

      return a.originalIndex - b.originalIndex;
    });
}

function serializeMatch(match: MatchWithResults) {
  return {
    id: match.id,
    title: match.title,
    date: match.date.toISOString(),
    status: match.status,
    results: match.results
      .filter((result) => Boolean(result.player))
      .map((result) => ({
        id: result.id,
        playerId: result.playerId,
        teamId: result.player.teamId,
        playerName: result.player.name,
        teamName: result.player.team?.name ?? "",
        rawScore: result.rawScore ?? 0,
        points: result.points ?? 0,
        rank: result.rank ?? null,
      })),
  };
}

function buildScoreUpdateData(isPostSeason: boolean, amount: number) {
  return isPostSeason
    ? {
        totalScore: { increment: amount },
        postSeasonTotalScore: { increment: amount },
      }
    : {
        totalScore: { increment: amount },
        regularTotalScore: { increment: amount },
      };
}

async function lockTeamsForUpdate(tx: Prisma.TransactionClient, teamIds: string[]): Promise<LockedTeam[]> {
  const sortedIds = [...new Set(teamIds)].sort();
  if (sortedIds.length === 0) {
    return [];
  }

  return tx.$queryRaw<LockedTeam[]>`
    SELECT "id", "isPostSeason"
    FROM "Team"
    WHERE "id" IN (${Prisma.join(sortedIds)})
    ORDER BY "id" ASC
    FOR UPDATE
  `;
}

async function lockPlayersForUpdate(tx: Prisma.TransactionClient, playerIds: string[]): Promise<LockedPlayer[]> {
  const sortedIds = [...new Set(playerIds)].sort();
  if (sortedIds.length === 0) {
    return [];
  }

  return tx.$queryRaw<LockedPlayer[]>`
    SELECT "id", "teamId", "isPostSeason"
    FROM "Player"
    WHERE "id" IN (${Prisma.join(sortedIds)})
    ORDER BY "id" ASC
    FOR UPDATE
  `;
}

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const statusParam = searchParams.get("status");

    let statusFilter: MatchStatus | undefined;
    if (statusParam !== null) {
      if (!isValidMatchStatus(statusParam)) {
        return NextResponse.json({ error: "不正なstatusが指定されました" }, { status: 400 });
      }
      statusFilter = statusParam;
    }

    const matches = await prisma.match.findMany({
      where: statusFilter ? { status: statusFilter } : undefined,
      orderBy: [{ date: "desc" }, { id: "desc" }],
      include: {
        results: {
          orderBy: { rank: "asc" },
          include: {
            player: {
              include: { team: true },
            },
          },
        },
      },
    });

    return NextResponse.json(matches.map(serializeMatch));
  } catch (error) {
    console.error("failed to fetch matches", error);
    return NextResponse.json({ error: "試合一覧の取得に失敗しました" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    const payload = await parseJsonObject(req);
    const { title, results } = payload;

    const normalizedResults = validateAndNormalizeResults(results);
    const rankedResults = sortRankedResults(normalizedResults);

    const playerIds = [...new Set(rankedResults.map((res) => res.playerId))];
    const teamIds = [...new Set(rankedResults.map((res) => res.teamId))];

    const delta = computeScoreDelta(
      [],
      rankedResults.map((res) => ({
        playerId: res.playerId,
        teamId: res.teamId,
        points: res.points,
      })),
    );

    const newMatch = await prisma.$transaction(async (tx) => {
      // ポストシーズン切替と直列化するため、Team → Player の順で行ロックしてから isPostSeason を取得
      const teams = await lockTeamsForUpdate(tx, teamIds);
      const players = await lockPlayersForUpdate(tx, playerIds);

      const teamMap = new Map(teams.map((t) => [t.id, t]));
      const playerMap = new Map(players.map((p) => [p.id, p]));

      for (const res of rankedResults) {
        const player = playerMap.get(res.playerId);
        if (!player) {
          throw new ApiError(`選手が見つかりません: ${res.playerId}`, 400);
        }
        if (player.teamId !== res.teamId || !teamMap.has(res.teamId)) {
          throw new ApiError("選手とチームの組み合わせが不正です", 400);
        }
      }

      const createdMatch = await tx.match.create({
        data: {
          title: typeof title === "string" && title.trim() ? title.trim() : "リーグ戦",
          status: "FINISHED",
          results: {
            create: rankedResults.map((res, index) => ({
              playerId: res.playerId,
              rawScore: res.rawScore,
              points: res.points,
              rank: index + 1,
            })),
          },
        },
      });

      const scoreUpdates: Promise<unknown>[] = [];

      for (const [playerId, rawAmount] of Object.entries(delta?.players ?? {})) {
        const amount = normalizeDeltaAmount(rawAmount);
        if (amount === 0) continue;
        const playerRecord = playerMap.get(playerId);
        if (!playerRecord) continue;

        scoreUpdates.push(
          tx.player.update({
            where: { id: playerId },
            data: buildScoreUpdateData(playerRecord.isPostSeason, amount),
          }),
        );
      }

      for (const [teamId, rawAmount] of Object.entries(delta?.teams ?? {})) {
        const amount = normalizeDeltaAmount(rawAmount);
        if (amount === 0) continue;
        const teamRecord = teamMap.get(teamId);
        if (!teamRecord) continue;

        scoreUpdates.push(
          tx.team.update({
            where: { id: teamId },
            data: buildScoreUpdateData(teamRecord.isPostSeason, amount),
          }),
        );
      }

      await Promise.all(scoreUpdates);

      return createdMatch;
    }, TX_OPTIONS);

    return NextResponse.json({ message: "試合結果を登録しました！", match: newMatch }, { status: 201 });
  } catch (error) {
    console.error("match registration failed:", error);

    if (error instanceof ApiError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }

    return NextResponse.json({ error: "登録中にエラーが発生しました" }, { status: 500 });
  }
}

export async function PATCH(req: Request) {
  try {
    const payload = await parseJsonObject(req);
    const { matchId, title, results } = payload;

    if (!matchId || typeof matchId !== "string" || !matchId.trim()) {
      return NextResponse.json({ error: "対象の試合IDがありません" }, { status: 400 });
    }

    const trimmedMatchId = matchId.trim();
    const normalizedResults = validateAndNormalizeResults(results);
    const rankedResults = sortRankedResults(normalizedResults);

    await prisma.$transaction(async (tx) => {
      // 同一試合に対する並行編集・削除を直列化するための行ロック
      const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "Match" WHERE "id" = ${trimmedMatchId} FOR UPDATE
      `;

      if (lockedRows.length === 0) {
        throw new ApiError("編集対象の試合が見つかりません", 404);
      }

      const existingMatch = await tx.match.findUnique({
        where: { id: trimmedMatchId },
        include: {
          results: {
            include: {
              player: { select: { teamId: true } },
            },
          },
        },
      });

      if (!existingMatch) {
        throw new ApiError("編集対象の試合が見つかりません", 404);
      }

      const oldResults = existingMatch.results
        .filter((result) => Boolean(result.player))
        .map((result) => ({
          playerId: result.playerId,
          teamId: result.player.teamId,
          points: Number(result.points ?? 0),
        }));

      const delta = computeScoreDelta(
        oldResults,
        rankedResults.map((res) => ({
          playerId: res.playerId,
          teamId: res.teamId,
          points: Number(res.points ?? 0),
        })),
      );

      const playerDeltas = delta?.players ?? {};
      const teamDeltas = delta?.teams ?? {};

      const allTeamIds = [...new Set([...Object.keys(teamDeltas), ...rankedResults.map((r) => r.teamId)])];
      const allPlayerIds = [...new Set([...Object.keys(playerDeltas), ...rankedResults.map((r) => r.playerId)])];

      // ポストシーズン切替と直列化するため、Team → Player の順で行ロックしてから isPostSeason を取得
      const teams = await lockTeamsForUpdate(tx, allTeamIds);
      const players = await lockPlayersForUpdate(tx, allPlayerIds);

      const teamMap = new Map(teams.map((t) => [t.id, t]));
      const playerMap = new Map(players.map((p) => [p.id, p]));

      for (const res of rankedResults) {
        const player = playerMap.get(res.playerId);
        if (!player) {
          throw new ApiError(`選手が見つかりません: ${res.playerId}`, 400);
        }
        if (player.teamId !== res.teamId || !teamMap.has(res.teamId)) {
          throw new ApiError("選手とチームの組み合わせが不正です", 400);
        }
      }

      const scoreUpdates: Promise<unknown>[] = [];

      for (const [playerId, rawAmount] of Object.entries(playerDeltas)) {
        const amount = normalizeDeltaAmount(rawAmount);
        if (amount === 0) continue;
        const playerRecord = playerMap.get(playerId);
        if (!playerRecord) continue;

        scoreUpdates.push(
          tx.player.update({
            where: { id: playerId },
            data: buildScoreUpdateData(playerRecord.isPostSeason, amount),
          }),
        );
      }

      for (const [teamId, rawAmount] of Object.entries(teamDeltas)) {
        const amount = normalizeDeltaAmount(rawAmount);
        if (amount === 0) continue;
        const teamRecord = teamMap.get(teamId);
        if (!teamRecord) continue;

        scoreUpdates.push(
          tx.team.update({
            where: { id: teamId },
            data: buildScoreUpdateData(teamRecord.isPostSeason, amount),
          }),
        );
      }

      await Promise.all(scoreUpdates);

      await tx.matchResult.deleteMany({ where: { matchId: trimmedMatchId } });

      await Promise.all([
        tx.match.update({
          where: { id: trimmedMatchId },
          data: {
            title: typeof title === "string" && title.trim() ? title.trim() : existingMatch.title ?? "リーグ戦",
          },
        }),
        tx.matchResult.createMany({
          data: rankedResults.map((res, index) => ({
            matchId: trimmedMatchId,
            playerId: res.playerId,
            rawScore: res.rawScore,
            points: res.points,
            rank: index + 1,
          })),
        }),
      ]);
    }, TX_OPTIONS);

    return NextResponse.json({ message: "試合結果を更新しました。", matchId: trimmedMatchId });
  } catch (error) {
    console.error("match update failed:", error);

    if (error instanceof ApiError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }

    return NextResponse.json({ error: "更新中にエラーが発生しました" }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const rawBody: unknown = await req.json().catch(() => null);
    const body = isPlainObject(rawBody) ? rawBody : {};
    const rawMatchId = body.matchId ?? searchParams.get("matchId");
    const matchId = typeof rawMatchId === "string" ? rawMatchId.trim() : "";

    if (!matchId) {
      return NextResponse.json({ error: "削除対象の試合IDがありません" }, { status: 400 });
    }

    const backup = await prisma.$transaction(async (tx) => {
      // 同一試合に対する並行編集・削除を直列化するための行ロック
      const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "Match" WHERE "id" = ${matchId} FOR UPDATE
      `;

      if (lockedRows.length === 0) {
        throw new ApiError("削除対象の試合が見つかりません", 404);
      }

      const match = await tx.match.findUnique({
        where: { id: matchId },
        include: {
          results: {
            orderBy: { rank: "asc" },
            include: {
              player: {
                select: {
                  id: true,
                  name: true,
                  teamId: true,
                  team: {
                    select: {
                      id: true,
                      name: true,
                    },
                  },
                },
              },
            },
          },
        },
      });

      if (!match) {
        throw new ApiError("削除対象の試合が見つかりません", 404);
      }

      const validResults = match.results.filter((result) => Boolean(result.player));
      const oldResults = validResults.map((result) => ({
        playerId: result.playerId,
        teamId: result.player.teamId,
        points: Number(result.points ?? 0),
      }));

      const delta = computeScoreDelta(oldResults, []);
      const playerDeltas = delta?.players ?? {};
      const teamDeltas = delta?.teams ?? {};

      // ポストシーズン切替と直列化するため、Team → Player の順で行ロックしてから isPostSeason を取得
      const teams = await lockTeamsForUpdate(tx, Object.keys(teamDeltas));
      const players = await lockPlayersForUpdate(tx, Object.keys(playerDeltas));

      const teamMap = new Map(teams.map((t) => [t.id, t]));
      const playerMap = new Map(players.map((p) => [p.id, p]));

      const scoreUpdates: Promise<unknown>[] = [];
      const appliedPlayerAdjustments: Array<{
        playerId: string;
        amount: number;
        isPostSeason: boolean;
      }> = [];
      const appliedTeamAdjustments: Array<{
        teamId: string;
        amount: number;
        isPostSeason: boolean;
      }> = [];

      for (const [playerId, rawAmount] of Object.entries(playerDeltas)) {
        const amount = normalizeDeltaAmount(rawAmount);
        if (amount === 0) continue;
        const playerRecord = playerMap.get(playerId);
        if (!playerRecord) continue;

        appliedPlayerAdjustments.push({
          playerId,
          amount,
          isPostSeason: playerRecord.isPostSeason,
        });

        scoreUpdates.push(
          tx.player.update({
            where: { id: playerId },
            data: buildScoreUpdateData(playerRecord.isPostSeason, amount),
          }),
        );
      }

      for (const [teamId, rawAmount] of Object.entries(teamDeltas)) {
        const amount = normalizeDeltaAmount(rawAmount);
        if (amount === 0) continue;
        const teamRecord = teamMap.get(teamId);
        if (!teamRecord) continue;

        appliedTeamAdjustments.push({
          teamId,
          amount,
          isPostSeason: teamRecord.isPostSeason,
        });

        scoreUpdates.push(
          tx.team.update({
            where: { id: teamId },
            data: buildScoreUpdateData(teamRecord.isPostSeason, amount),
          }),
        );
      }

      await Promise.all(scoreUpdates);

      // 削除直前の完全スナップショットを同一トランザクション内で保存
      const snapshotPayload = {
        match: {
          id: match.id,
          title: match.title,
          date: match.date.toISOString(),
          status: match.status,
        },
        results: validResults.map((result) => ({
          playerId: result.playerId,
          playerName: result.player.name,
          teamId: result.player.teamId,
          teamName: result.player.team?.name ?? "",
          wind: result.wind ?? null,
          rawScore: result.rawScore ?? null,
          points: result.points ?? null,
          rank: result.rank ?? null,
        })),

        appliedAdjustments: {
          players: appliedPlayerAdjustments,
          teams: appliedTeamAdjustments,
        },
      };

      const createdBackup = await tx.deletedMatchBackup.create({
        data: {
          originalMatchId: match.id,
          title: match.title,
          matchDate: match.date,
          snapshot: JSON.stringify(snapshotPayload),
        },
        select: { id: true },
      });

      await tx.matchResult.deleteMany({ where: { matchId } });
      await tx.match.delete({ where: { id: matchId } });

      return createdBackup;
    }, TX_OPTIONS);

    return NextResponse.json({
      message: "試合結果を削除しました。（バックアップを保存しました）",
      backupId: backup.id,
    });
  } catch (error) {
    console.error("match delete failed:", error);

    if (error instanceof ApiError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }

    return NextResponse.json({ error: "削除中にエラーが発生しました" }, { status: 500 });
  }
}
