import { NextResponse } from "next/server";
import { PrismaClient } from "@prisma/client";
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

class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

type LockedScoreRow = {
  id: string;
  totalScore: number;
  regularTotalScore: number;
  postSeasonTotalScore: number;
  isPostSeason: boolean;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function roundScore(value: number): number {
  const rounded = Math.round(value * 1000) / 1000;
  return rounded === 0 ? 0 : rounded;
}

export async function POST(request: Request) {
  try {
    const session = await auth();
    if (!session?.user) {
      return NextResponse.json({ error: "ログインが必要です" }, { status: 401 });
    }

    const role = (session.user as any).role as "ADMIN" | "MANAGER" | undefined;
    if (role !== "ADMIN") {
      return NextResponse.json({ error: "管理者のみがポストシーズンを開始できます" }, { status: 403 });
    }

    const rawBody: unknown = await request.json().catch(() => null);
    const body = isPlainObject(rawBody) ? rawBody : {};
    const force = body.force === true;

    if (!force) {
      return NextResponse.json(
        { error: "シーズン途中のデータを破損しないよう、ポストシーズン開始は明示的に force: true を指定して実行してください。" },
        { status: 400 },
      );
    }

    await prisma.$transaction(async (tx) => {
      // matches/route.ts と同じ順序（Team ID昇順 → Player ID昇順）で行ロックし、
      // 試合結果の登録・編集・削除と完全に直列化してから最新スコアを読み取る
      const teams = await tx.$queryRaw<LockedScoreRow[]>`
        SELECT "id", "totalScore", "regularTotalScore", "postSeasonTotalScore", "isPostSeason"
        FROM "Team"
        ORDER BY "id" ASC
        FOR UPDATE
      `;

      const players = await tx.$queryRaw<LockedScoreRow[]>`
        SELECT "id", "totalScore", "regularTotalScore", "postSeasonTotalScore", "isPostSeason"
        FROM "Player"
        ORDER BY "id" ASC
        FOR UPDATE
      `;

      // すでにポストシーズンへ移行済み（またはポストシーズン成績が存在）の場合のみ二重実行を防止
      const isAlreadyPostSeason =
        teams.some((team) => team.isPostSeason || team.postSeasonTotalScore !== 0) ||
        players.some((player) => player.isPostSeason || player.postSeasonTotalScore !== 0);

      if (isAlreadyPostSeason) {
        throw new ApiError(
          "すでにポストシーズンが開始されているか、ポストシーズンの成績が記録されています。二重実行を防ぐため処理を中止しました。",
          409,
        );
      }

      await Promise.all([
        ...teams.map((team) =>
          tx.team.update({
            where: { id: team.id },
            data: {
              regularTotalScore: team.totalScore,
              postSeasonTotalScore: 0,
              totalScore: roundScore(team.totalScore / 2),
              isPostSeason: true,
            },
          }),
        ),
        ...players.map((player) =>
          tx.player.update({
            where: { id: player.id },
            data: {
              regularTotalScore: player.totalScore,
              postSeasonTotalScore: 0,
              totalScore: roundScore(player.totalScore / 2),
              isPostSeason: true,
            },
          }),
        ),
      ]);
    }, TX_OPTIONS);

    return NextResponse.json({ message: "ポストシーズンを開始しました。全チームのポイントが半分になりました。" });
  } catch (error) {
    console.error("post-season failure:", error);

    if (error instanceof ApiError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }

    return NextResponse.json({ error: "ポストシーズンの開始に失敗しました" }, { status: 500 });
  }
}