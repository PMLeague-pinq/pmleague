import { NextResponse } from "next/server";
import { MatchStatus, Prisma, PrismaClient, Wind } from "@prisma/client";
import { auth } from "@/auth";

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
const VALID_WINDS = new Set<string>(Object.values(Wind));

class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

type SessionUserWithRole = {
  role?: "ADMIN" | "MANAGER";
};

type SnapshotResult = {
  playerId: string;
  playerName: string;
  teamId: string;
  teamName: string;
  wind: Wind | null;
  rawScore: number | null;
  points: number | null;
  rank: number | null;
};

type PlayerAdjustment = {
  playerId: string;
  amount: number;
  isPostSeason: boolean;
};

type TeamAdjustment = {
  teamId: string;
  amount: number;
  isPostSeason: boolean;
};

type BackupSnapshot = {
  match: {
    id: string;
    title: string | null;
    date: Date;
    status: MatchStatus;
  };
  results: SnapshotResult[];
  appliedAdjustments: {
    players: PlayerAdjustment[];
    teams: TeamAdjustment[];
  };
};

type LockedPlayerRow = {
  id: string;
  teamId: string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidInt32(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= INT32_MIN && value <= INT32_MAX;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isValidMatchStatus(value: unknown): value is MatchStatus {
  return typeof value === "string" && VALID_MATCH_STATUSES.has(value);
}

function isValidWind(value: unknown): value is Wind {
  return typeof value === "string" && VALID_WINDS.has(value);
}

function parseAndValidateSnapshot(raw: string): BackupSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiError("バックアップデータが破損しています（JSON形式不正）", 400);
  }

  if (!isPlainObject(parsed)) {
    throw new ApiError("バックアップデータの形式が不正です", 400);
  }

  // match の検証
  const rawMatch = parsed.match;
  if (!isPlainObject(rawMatch)) {
    throw new ApiError("バックアップに試合情報が含まれていません", 400);
  }

  if (!isNonEmptyString(rawMatch.id)) {
    throw new ApiError("バックアップの試合IDが不正です", 400);
  }

  if (rawMatch.title !== null && rawMatch.title !== undefined && typeof rawMatch.title !== "string") {
    throw new ApiError("バックアップの試合タイトルが不正です", 400);
  }

  if (typeof rawMatch.date !== "string" || rawMatch.date.trim().length === 0) {
    throw new ApiError("バックアップの試合日時が欠けています", 400);
  }

  const parsedDate = new Date(rawMatch.date);
  if (Number.isNaN(parsedDate.getTime())) {
    throw new ApiError("バックアップの試合日時が不正です", 400);
  }

  if (!isValidMatchStatus(rawMatch.status)) {
    throw new ApiError("バックアップの試合ステータスが不正です", 400);
  }

  // results の検証
  if (!Array.isArray(parsed.results) || parsed.results.length === 0) {
    throw new ApiError("バックアップに成績データが含まれていません", 400);
  }

  const validatedResults: SnapshotResult[] = [];
  const seenPlayerIds = new Set<string>();

  for (const item of parsed.results) {
    if (!isPlainObject(item)) {
      throw new ApiError("バックアップの成績データ形式が不正です", 400);
    }

    if (!isNonEmptyString(item.playerId) || !isNonEmptyString(item.teamId)) {
      throw new ApiError("バックアップの選手IDまたはチームIDが欠けています", 400);
    }

    const playerId = item.playerId.trim();
    const teamId = item.teamId.trim();

    if (seenPlayerIds.has(playerId)) {
      throw new ApiError("バックアップの成績データに同じ選手が重複しています", 400);
    }
    seenPlayerIds.add(playerId);

    if (typeof item.playerName !== "string" || typeof item.teamName !== "string") {
      throw new ApiError("バックアップの選手名またはチーム名が不正です", 400);
    }

    const wind = item.wind === null ? null : item.wind;
    if (wind !== null && !isValidWind(wind)) {
      throw new ApiError("バックアップの風（席順）が不正です", 400);
    }

    // rawScore / points は SCHEDULED 試合等で null になり得るため null をそのまま許容
    if (item.rawScore !== null && !isValidInt32(item.rawScore)) {
      throw new ApiError("バックアップの素点が不正です", 400);
    }

    if (item.points !== null && !isFiniteNumber(item.points)) {
      throw new ApiError("バックアップのポイントが不正です", 400);
    }

    if (item.rank !== null && !isValidInt32(item.rank)) {
      throw new ApiError("バックアップの順位が不正です", 400);
    }

    validatedResults.push({
      playerId,
      playerName: item.playerName,
      teamId,
      teamName: item.teamName,
      wind,
      rawScore: item.rawScore,
      points: item.points,
      rank: item.rank,
    });
  }

  // appliedAdjustments の検証（重複IDチェックを含む）
  const rawAdjustments = parsed.appliedAdjustments;
  if (!isPlainObject(rawAdjustments)) {
    throw new ApiError("バックアップにスコア調整履歴が含まれていません", 400);
  }

  if (!Array.isArray(rawAdjustments.players) || !Array.isArray(rawAdjustments.teams)) {
    throw new ApiError("バックアップのスコア調整履歴の形式が不正です", 400);
  }

  const playerAdjustments: PlayerAdjustment[] = [];
  const seenAdjustmentPlayerIds = new Set<string>();

  for (const item of rawAdjustments.players) {
    if (
      !isPlainObject(item) ||
      !isNonEmptyString(item.playerId) ||
      !isFiniteNumber(item.amount) ||
      typeof item.isPostSeason !== "boolean"
    ) {
      throw new ApiError("バックアップの選手スコア調整履歴が不正です", 400);
    }

    const playerId = item.playerId.trim();
    if (seenAdjustmentPlayerIds.has(playerId)) {
      throw new ApiError("バックアップの選手スコア調整履歴に同じ選手が重複しています", 400);
    }
    seenAdjustmentPlayerIds.add(playerId);

    playerAdjustments.push({
      playerId,
      amount: item.amount,
      isPostSeason: item.isPostSeason,
    });
  }

  const teamAdjustments: TeamAdjustment[] = [];
  const seenAdjustmentTeamIds = new Set<string>();

  for (const item of rawAdjustments.teams) {
    if (
      !isPlainObject(item) ||
      !isNonEmptyString(item.teamId) ||
      !isFiniteNumber(item.amount) ||
      typeof item.isPostSeason !== "boolean"
    ) {
      throw new ApiError("バックアップのチームスコア調整履歴が不正です", 400);
    }

    const teamId = item.teamId.trim();
    if (seenAdjustmentTeamIds.has(teamId)) {
      throw new ApiError("バックアップのチームスコア調整履歴に同じチームが重複しています", 400);
    }
    seenAdjustmentTeamIds.add(teamId);

    teamAdjustments.push({
      teamId,
      amount: item.amount,
      isPostSeason: item.isPostSeason,
    });
  }

  return {
    match: {
      id: rawMatch.id.trim(),
      title: rawMatch.title ?? null,
      date: parsedDate,
      status: rawMatch.status,
    },
    results: validatedResults,
    appliedAdjustments: {
      players: playerAdjustments,
      teams: teamAdjustments,
    },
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

async function requireAdmin(): Promise<void> {
  const session = await auth();
  if (!session?.user) {
    throw new ApiError("ログインが必要です", 401);
  }
  const user = session.user as SessionUserWithRole;
  if (user.role !== "ADMIN") {
    throw new ApiError("管理者のみ操作できます", 403);
  }
}

// 未復元のバックアップ一覧を取得
export async function GET() {
  try {
    await requireAdmin();

    const backups = await prisma.deletedMatchBackup.findMany({
      where: { restoredAt: null },
      orderBy: { deletedAt: "desc" },
      take: 50,
    });

    const formatted = backups.map((b) => {
      let results: SnapshotResult[] = [];
      try {
        results = parseAndValidateSnapshot(b.snapshot).results;
      } catch {
        results = [];
      }

      return {
        id: b.id,
        originalMatchId: b.originalMatchId,
        title: b.title,
        matchDate: b.matchDate.toISOString(),
        deletedAt: b.deletedAt.toISOString(),
        results,
      };
    });

    return NextResponse.json(formatted);
  } catch (error) {
    console.error("failed to fetch match backups:", error);
    if (error instanceof ApiError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "バックアップ一覧の取得に失敗しました" }, { status: 500 });
  }
}

// バックアップから試合結果とスコアを復元
export async function POST(req: Request) {
  try {
    await requireAdmin();

    const rawBody: unknown = await req.json().catch(() => null);
    if (!isPlainObject(rawBody)) {
      return NextResponse.json({ error: "リクエストの形式が不正です" }, { status: 400 });
    }

    const backupId = typeof rawBody.backupId === "string" ? rawBody.backupId.trim() : "";
    if (!backupId) {
      return NextResponse.json({ error: "復元対象のバックアップIDがありません" }, { status: 400 });
    }

    const restoredMatch = await prisma.$transaction(async (tx) => {
      // バックアップ行をロックして二重復元を防止
      const lockedBackups = await tx.$queryRaw<
        Array<{ id: string; snapshot: string; restoredAt: Date | null }>
      >`
        SELECT "id", "snapshot", "restoredAt"
        FROM "DeletedMatchBackup"
        WHERE "id" = ${backupId}
        FOR UPDATE
      `;

      if (lockedBackups.length === 0) {
        throw new ApiError("指定されたバックアップが見つかりません", 404);
      }

      const target = lockedBackups[0];
      if (target.restoredAt !== null) {
        throw new ApiError("このバックアップはすでに復元済みです", 409);
      }

      const snapshot = parseAndValidateSnapshot(target.snapshot);

      const teamIds = [
        ...new Set([
          ...snapshot.results.map((r) => r.teamId),
          ...snapshot.appliedAdjustments.teams.map((t) => t.teamId),
        ]),
      ].sort();

      const playerIds = [
        ...new Set([
          ...snapshot.results.map((r) => r.playerId),
          ...snapshot.appliedAdjustments.players.map((p) => p.playerId),
        ]),
      ].sort();

      // 他APIと同じ順序（Team ID昇順 → Player ID昇順）で行ロック
      const lockedTeams =
        teamIds.length > 0
          ? await tx.$queryRaw<Array<{ id: string }>>`
              SELECT "id" FROM "Team" WHERE "id" IN (${Prisma.join(teamIds)}) ORDER BY "id" ASC FOR UPDATE
            `
          : [];

      const lockedPlayers =
        playerIds.length > 0
          ? await tx.$queryRaw<LockedPlayerRow[]>`
              SELECT "id", "teamId" FROM "Player" WHERE "id" IN (${Prisma.join(playerIds)}) ORDER BY "id" ASC FOR UPDATE
            `
          : [];

      const existingTeamIds = new Set(lockedTeams.map((t) => t.id));
      const playerMap = new Map(lockedPlayers.map((p) => [p.id, p]));

      // 選手の存在確認と現在の所属チーム整合性を検証
      for (const r of snapshot.results) {
        const currentPlayer = playerMap.get(r.playerId);
        if (!currentPlayer) {
          throw new ApiError(`復元対象の選手（${r.playerName}）が存在しないため復元できません`, 400);
        }
        if (!existingTeamIds.has(r.teamId) || currentPlayer.teamId !== r.teamId) {
          throw new ApiError(
            `復元対象の選手（${r.playerName}）の所属チームがバックアップ時点と一致しないため復元できません`,
            400,
          );
        }
      }

      for (const adj of snapshot.appliedAdjustments.players) {
        if (!playerMap.has(adj.playerId)) {
          throw new ApiError(`スコア復元対象の選手（${adj.playerId}）が存在しないため復元できません`, 400);
        }
      }

      for (const adj of snapshot.appliedAdjustments.teams) {
        if (!existingTeamIds.has(adj.teamId)) {
          throw new ApiError(`スコア復元対象のチーム（${adj.teamId}）が存在しないため復元できません`, 400);
        }
      }

      // 元の日時・タイトル・成績（null の素点・ポイントもそのまま）を再作成
      const createdMatch = await tx.match.create({
        data: {
          title: snapshot.match.title ?? "リーグ戦",
          date: snapshot.match.date,
          status: snapshot.match.status,
          results: {
            create: snapshot.results.map((r) => ({
              playerId: r.playerId,
              wind: r.wind,
              rawScore: r.rawScore,
              points: r.points,
              rank: r.rank,
            })),
          },
        },
      });

      // 削除時に差し引いたスコアと完全に逆の加減算（-amount）を適用
      const scoreUpdates: Promise<unknown>[] = [];

      for (const adj of snapshot.appliedAdjustments.players) {
        const revertAmount = Math.round(-adj.amount * 1000) / 1000;
        if (revertAmount === 0) continue;

        scoreUpdates.push(
          tx.player.update({
            where: { id: adj.playerId },
            data: buildScoreUpdateData(adj.isPostSeason, revertAmount),
          }),
        );
      }

      for (const adj of snapshot.appliedAdjustments.teams) {
        const revertAmount = Math.round(-adj.amount * 1000) / 1000;
        if (revertAmount === 0) continue;

        scoreUpdates.push(
          tx.team.update({
            where: { id: adj.teamId },
            data: buildScoreUpdateData(adj.isPostSeason, revertAmount),
          }),
        );
      }

      await Promise.all(scoreUpdates);

      await tx.deletedMatchBackup.update({
        where: { id: backupId },
        data: { restoredAt: new Date() },
      });

      return createdMatch;
    }, TX_OPTIONS);

    return NextResponse.json({
      message: "削除した試合結果を復元しました！",
      matchId: restoredMatch.id,
    });
  } catch (error) {
    console.error("match restore failed:", error);
    if (error instanceof ApiError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "試合結果の復元に失敗しました" }, { status: 500 });
  }
}