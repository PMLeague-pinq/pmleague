-- schema.prisma とマイグレーション履歴のずれを解消する。
--
-- SeasonArchive は schema.prisma にあるのに、作成するマイグレーションが無かった。
-- 既に `prisma db push` などでテーブルを作成済みのデータベースでも失敗しないよう、
-- どちらも IF NOT EXISTS で書いてある（存在すれば何もしない）。

-- CreateTable
CREATE TABLE IF NOT EXISTS "SeasonArchive" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "data" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SeasonArchive_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
-- 20260701000000_add_player_slot_order で作成済みのインデックス。
-- schema.prisma 側に宣言が無かったため、db push で作ったデータベースには存在しない場合がある。
CREATE INDEX IF NOT EXISTS "Player_teamId_slotOrder_idx" ON "Player"("teamId", "slotOrder");
