#!/usr/bin/env node
// Fixed prices became per FINISH on 2026-12-03 (`fixedprice` is keyed by
// scryfallid + finish). `prisma db push` gives every existing pin
// finish = 'nonfoil'; before that, a pin applied to EVERY finish of its
// printing. This keeps every stock row's price exactly as it is:
//
//   - a pin on a printing that has no nonfoil (foil-only, etched-only) moves
//     to the printing's own first finish;
//   - a pin whose printing has stock in another finish is copied to that
//     finish too, because those rows were already carrying the pin's price.
//     The Precios page then lists them apart, and staff can drop the copy
//     ("Volver a CK") where the foil should follow the market.
//
//   node -r dotenv/config scripts/backfillFixedPriceFinish.mjs
//
// Idempotent: run it once right after the db push; running it again only
// re-copies pins onto finishes that have stock and no pin of their own.
import { createPrismaClient } from "../services/prisma.js";
import { finishesFor } from "../services/finishes.js";

const prisma = createPrismaClient();

const pins = await prisma.fixedprice.findMany({
  include: { cardgeneral: { select: { finishes: true } } },
});

let moved = 0;
let copied = 0;
for (const pin of pins) {
  const finishes = finishesFor(pin.cardgeneral);
  let finish = pin.finish;
  if (!finishes.includes(finish)) {
    const target = finishes[0];
    const clash = await prisma.fixedprice.findUnique({
      where: { scryfallid_finish: { scryfallid: pin.scryfallid, finish: target } },
    });
    if (!clash) {
      await prisma.fixedprice.update({
        where: { scryfallid_finish: { scryfallid: pin.scryfallid, finish } },
        data: { finish: target },
      });
      finish = target;
      moved++;
    }
  }

  const stocked = await prisma.card.findMany({
    where: { scryfallid: pin.scryfallid, variant: { not: finish } },
    distinct: ["variant"],
    select: { variant: true },
  });
  for (const { variant } of stocked) {
    if (!variant) continue;
    const { count } = await prisma.fixedprice.createMany({
      data: [
        {
          scryfallid: pin.scryfallid,
          finish: variant,
          price: pin.price,
          buyprice: pin.buyprice,
          revert: pin.revert,
          updated: pin.updated,
        },
      ],
      skipDuplicates: true,
    });
    copied += count;
  }
}

console.log(
  `${pins.length} pin(s): ${moved} moved to the printing's own finish, ` +
    `${copied} copied to another finish with stock.`
);
await prisma.$disconnect();
