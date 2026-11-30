#!/usr/bin/env node
// Orders completed before delivery and charging were split were always
// charged at the same moment they were handed over, so their `paidat` is
// their `closed`. Without this they would all read "Falta cobrar".
//
//   node -r dotenv/config scripts/backfillOrderPaid.mjs
//
// Idempotent: only touches completed orders with no `paidat` yet. Run it ONCE,
// right after `prisma db push` adds the column — run later, it would also mark
// orders delivered-but-not-charged under the new flow as paid.
import { createPrismaClient } from "../services/prisma.js";

const prisma = createPrismaClient();
const count = await prisma.$executeRaw`
  UPDATE "order" SET paidat = COALESCE(closed, created)
  WHERE status = 'completed' AND paidat IS NULL`;
console.log(`Marked ${count} completed order(s) as paid.`);
await prisma.$disconnect();
