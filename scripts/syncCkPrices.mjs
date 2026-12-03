#!/usr/bin/env node
// CLI wrapper around the CardKingdom pricelist sync.
//
//   npm run sync:ckprices            # scheduled every 10 minutes on Heroku
//   npm run sync:ckprices -- --force # ignore "unchanged" and reprocess
//
// Logs a syncrun only when prices were processed or the run failed; the
// frequent "nothing new" outcome is silent (see services/ckPriceSync.mjs).
import { createPrismaClient } from "../services/prisma.js";
import { syncCardKingdomPrices, RUN_SOURCE } from "../services/ckPriceSync.mjs";

const prisma = createPrismaClient();
const log = (msg) => process.stdout.write(`${msg}\n`);

try {
  const result = await syncCardKingdomPrices(prisma, {
    log,
    force: process.argv.includes("--force"),
  });
  if (result.status === "updated") {
    await prisma.syncrun.create({
      data: {
        source: RUN_SOURCE,
        bulkid: result.lastModified,
        bulkupdated: result.createdAt,
        cards: result.written,
        ok: true,
        started: result.started,
        finished: result.finished,
      },
    });
  }
} catch (err) {
  console.error("CardKingdom price sync failed:", err);
  process.exitCode = 1;
  try {
    await prisma.syncrun.create({
      data: {
        source: RUN_SOURCE,
        ok: false,
        error: String(err?.message ?? err).slice(0, 500),
        started: Math.round(Date.now() / 1000),
        finished: Math.round(Date.now() / 1000),
      },
    });
  } catch {
    // The database is what failed; nothing more to record with.
  }
} finally {
  await prisma.$disconnect();
}
