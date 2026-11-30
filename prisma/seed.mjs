// 開発用サンプルデータ投入スクリプト
//
//   node --env-file=.env prisma/seed.mjs
//
// 空のデータベースにだけ投入します。1件でもデータがあれば何もせず終了するので、
// 本番DBに向けて誤って実行しても既存の成績は壊れません。
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";

const url = process.env.DATABASE_URL ?? "";
if (!/^postgres(ql)?:\/\//.test(url)) {
  console.error("DATABASE_URL が未設定です。.env に接続文字列を貼り付けてください。");
  process.exit(1);
}

const adminPassword = process.env.SEED_ADMIN_PASSWORD ?? "";
if (adminPassword.length < 8) {
  console.error("SEED_ADMIN_PASSWORD（8文字以上）を .env に設定してください。");
  process.exit(1);
}

const prisma = new PrismaClient();

// 再現性のある疑似乱数（毎回同じサンプルデータになる）
function mulberry32(seed) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20261130);

const TEAMS = [
  { name: "サンプル・ドラゴンズ", color: "#ef4444", players: ["赤木", "青山", "白石", "黒田"] },
  { name: "サンプル・フェニックス", color: "#f59e0b", players: ["東", "南", "西", "北"] },
  { name: "サンプル・タイガース", color: "#22c55e", players: ["松本", "竹内", "梅田", "桜井"] },
  { name: "サンプル・ウィザーズ", color: "#3b82f6", players: ["一条", "二宮", "三上", "四谷"] },
];

const WINDS = ["EAST", "SOUTH", "WEST", "NORTH"];
const UMA = [50, 10, -10, -30]; // 管理画面の計算式と同じ（30000点返し）
const FINISHED_MATCHES = 12;

// 4人の素点（100点単位・合計100,000点）を作る
function randomRawScores() {
  const scores = [0, 1, 2].map(() => Math.round((25000 + (rand() - 0.5) * 40000) / 100) * 100);
  scores.push(100000 - scores.reduce((a, b) => a + b, 0));
  return scores;
}

async function main() {
  const [teams, players, matches, users] = await Promise.all([
    prisma.team.count(),
    prisma.player.count(),
    prisma.match.count(),
    prisma.user.count(),
  ]);
  if (teams + players + matches + users > 0) {
    console.error(
      `このDBには既にデータがあります（team:${teams} player:${players} match:${matches} user:${users}）。` +
        "上書きを避けるため中止しました。"
    );
    process.exit(1);
  }

  // チームと選手
  const createdTeams = [];
  for (const t of TEAMS) {
    const team = await prisma.team.create({
      data: {
        name: t.name,
        color: t.color,
        players: { create: t.players.map((name, i) => ({ name, slotOrder: i })) },
      },
      include: { players: { orderBy: { slotOrder: "asc" } } },
    });
    createdTeams.push(team);
  }

  // 管理者 + 各チームの監督
  const hash = await bcrypt.hash(adminPassword, 10);
  await prisma.user.create({
    data: { userId: "admin", name: "開発用管理者", password: hash, role: "ADMIN" },
  });
  for (const [i, team] of createdTeams.entries()) {
    await prisma.user.create({
      data: {
        userId: `manager${i + 1}`,
        name: `${team.name} 監督`,
        password: hash,
        role: "MANAGER",
        teamId: team.id,
      },
    });
  }

  // 終了済みの試合（週1ペースで過去にさかのぼる）
  const playerTotals = new Map();
  const teamTotals = new Map();
  const now = Date.now();
  for (let m = 0; m < FINISHED_MATCHES; m++) {
    const date = new Date(now - (FINISHED_MATCHES - m) * 7 * 24 * 60 * 60 * 1000);
    const lineup = createdTeams.map((team) => ({
      teamId: team.id,
      playerId: team.players[Math.floor(rand() * team.players.length)].id,
    }));
    const raws = randomRawScores();
    const seats = lineup.map((p, i) => ({ ...p, rawScore: raws[i], wind: WINDS[(i + m) % 4] }));
    const ranked = [...seats].sort((a, b) => b.rawScore - a.rawScore);

    await prisma.match.create({
      data: {
        title: `第${m + 1}節`,
        date,
        status: "FINISHED",
        results: {
          create: ranked.map((r, idx) => {
            const points = Number(((r.rawScore - 30000) / 1000 + UMA[idx]).toFixed(1));
            playerTotals.set(r.playerId, (playerTotals.get(r.playerId) ?? 0) + points);
            teamTotals.set(r.teamId, (teamTotals.get(r.teamId) ?? 0) + points);
            return { playerId: r.playerId, wind: r.wind, rawScore: r.rawScore, points, rank: idx + 1 };
          }),
        },
      },
    });
  }

  // 累計ポイントを反映（/api/matches の POST と同じ列を更新）
  for (const [id, total] of playerTotals) {
    const v = Number(total.toFixed(1));
    await prisma.player.update({ where: { id }, data: { totalScore: v, regularTotalScore: v } });
  }
  for (const [id, total] of teamTotals) {
    const v = Number(total.toFixed(1));
    await prisma.team.update({ where: { id }, data: { totalScore: v, regularTotalScore: v } });
  }

  // 次回予定（対戦カード確定済み1件 + 未定1件）
  await prisma.match.create({
    data: {
      title: `第${FINISHED_MATCHES + 1}節`,
      date: new Date(now + 7 * 24 * 60 * 60 * 1000),
      status: "SCHEDULED",
      results: {
        create: createdTeams.map((team, i) => ({ playerId: team.players[0].id, wind: WINDS[i] })),
      },
    },
  });
  await prisma.match.create({
    data: {
      title: `第${FINISHED_MATCHES + 2}節`,
      date: new Date(now + 14 * 24 * 60 * 60 * 1000),
      status: "SCHEDULED",
    },
  });

  console.log(
    `投入完了: チーム${createdTeams.length} / 選手${createdTeams.length * 4} / ` +
      `終了試合${FINISHED_MATCHES} / 予定2 / ユーザー${createdTeams.length + 1}`
  );
  console.log("ログインID: admin（管理者）, manager1〜4（監督）。パスワードは .env の SEED_ADMIN_PASSWORD。");
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
