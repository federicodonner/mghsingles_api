// Route file for store-side operations.
//
// Mounted behind `authentication` + `staff` (see app.js). Routes that should
// not be delegated to a shop hand carry `owner` individually: payouts, pricing
// policy and user roles.
import { Router } from "express";
var router = Router();
import { check, validationResult } from "express-validator";
import { Prisma } from "@prisma/client";
import { DEFAULT_FINISH, finishesFor } from "../services/finishes.js";
import messages from "../data/messages.js";
import asyncHandler from "../middleware/asyncHandler.js";
import { owner } from "../middleware/authentication.js";
import recordSale, { recordWithdrawal } from "../services/sales.js";
import {
  saleNet,
  saleRemaining,
  creditBalances,
  consumeCredit,
  saleMoneyOwed,
  payConsignor,
  ZERO as CREDIT_ZERO,
} from "../services/credit.js";
import {
  applyReferencePrices,
  pinnedSell,
  gradedSell,
} from "../services/pricing.js";
import { buildPlayerHistory } from "../services/playerHistory.js";
import { exchangeRate, setExchangeRate, toPesos } from "../services/exchange.js";
import {
  describeLocation,
  sortLocations,
  storeDisplayName,
  LOCATION_INCLUDE,
} from "../services/locations.js";
import { matches as matchesWishlist } from "./wishlist.js";
import { availabilityFor, availableOf } from "../services/availability.js";
import { setAsideMatch, MatchError } from "../services/matches.js";
import {
  readyQuantity,
  splitOffUnpulled,
  releaseExpiredOrders,
  refileOrder,
  refileInstructions,
  nowSeconds,
  expiryFromNow,
  cardSnapshot,
  lineDisplay,
  snapshotOrderLines,
} from "../services/orders.js";


// A player's spendable balance, split: sale money ("dinero en la tienda") and
// store credit. The order-completion sidebar asks this before offering credit
// as a way to pay (spending store credit first, then sale money).
router.get(
  "/credit/:playerId",
  [check("playerId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const collection = await prisma.collection.findFirst({
      where: { playerid: parseInt(req.params.playerId, 10), active: true },
      select: { id: true },
    });
    if (!collection) {
      return res.status(200).json({ saleMoney: "0.00", storeCredit: "0.00" });
    }
    const { saleMoney, storeCredit } = await creditBalances(prisma, collection.id);
    return res.status(200).json({
      saleMoney: saleMoney.toFixed(2),
      storeCredit: storeCredit.toFixed(2),
    });
  })
);


// Post a sale
router.post(
  "/sale",
  asyncHandler(async (req, res) => {
    // Gets cardId, price, quantity
    const soldCards = req.body.soldCards;

    if (!Array.isArray(soldCards) || !soldCards.length) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }

    // Verify that the data is correct
    const allDataCorrect = soldCards.every(
      (card) =>
        Number.isInteger(Number(card.id)) &&
        Number(card.saleQuantity) > 0 &&
        Number(card.price) >= 0
    );
    if (!allDataCorrect) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }

    // Verifies that there are no repeat ids in the array
    const ids = soldCards.map((c) => Number(c.id));
    if (new Set(ids).size !== ids.length) {
      return res.status(400).json({ message: messages.SALE_REPEAT_CARDS });
    }

    // Gets prisma from middleware
    const prisma = req.prisma;

    const cardsInDb = await prisma.card.findMany({
      where: { id: { in: ids } },
      include: {
        cardgeneral: { select: { name: true } },
        collection: { select: { percent: true } },
      },
    });
    const byId = new Map(cardsInDb.map((c) => [c.id, c]));

    // Verifies that the cards exist
    const cardNotFound = soldCards.find((c) => !byId.has(Number(c.id)));
    if (cardNotFound) {
      return res
        .status(400)
        .json({ message: messages.SEARCH_NOT_FOUND, card: cardNotFound });
    }

    // Verifies that there is enough quantity of each card in the collection
    const cardWithoutEnoughStock = soldCards.find(
      (c) => Number(c.saleQuantity) > byId.get(Number(c.id)).quantity
    );
    if (cardWithoutEnoughStock) {
      const inDb = byId.get(Number(cardWithoutEnoughStock.id));
      return res.status(400).json({
        message: messages.SALE_NOT_ENOUGH_STOCK,
        card: { ...inDb, cardname: inDb.cardgeneral?.name ?? null },
      });
    }

    // If all the data is correct, process the sale. This runs in a single
    // transaction: previously each insert and stock update was a separate
    // statement, so a failure part-way through left sales recorded against
    // stock that was never decremented.
    const today = Math.round(Date.now() / 1000);
    await prisma.$transaction(async (tx) => {
      for (const soldCard of soldCards) {
        await recordSale(tx, {
          card: byId.get(Number(soldCard.id)),
          quantity: parseInt(soldCard.saleQuantity, 10),
          price: Number(soldCard.price),
          date: today,
        });
      }
    });

    return res.status(201).json({ message: messages.SALE_PROCESSED });
  })
);

// Return user's details based on the token
// Copied from playerRoute here to use the superuser middleware
router.get(
  "/me",
  asyncHandler(async (req, res) => {
    // Gets the playerId from the authentication middleware
    const playerId = req.playerId;

    // Gets prisma from middleware
    const prisma = req.prisma;

    const user = await prisma.player.findUnique({
      where: { id: playerId },
      // Explicit select rather than deleting keys afterwards — the old code
      // did `delete user.passwordHash`, which never matched the actual
      // `passwordhash` column and shipped the bcrypt hash to the client.
      select: {
        name: true,
        email: true,
        phone: true,
        role: true,
      },
    });

    // If there are no results, return error
    if (!user) {
      return res.status(401).json({ message: messages.UNAUTHORIZED });
    }

    // If there is a user, return it
    return res.status(200).json(user);
  })
);

// Return payments and sales from collections
router.get(
  "/pendingpayments",
  owner,
  asyncHandler(async (req, res) => {
    // Gets prisma from middleware
    const prisma = req.prisma;

    const [sales, payments, collections] = await Promise.all([
      prisma.sale.findMany({
        select: {
          collectionid: true,
          price: true,
          percent: true,
          quantity: true,
          paidamount: true,
        },
      }),
      prisma.payment.groupBy({
        by: ["collectionid"],
        _sum: { ammount: true },
      }),
      prisma.collection.findMany({
        select: { id: true, player: { select: { name: true } } },
      }),
    ]);

    // Money is summed with Prisma's Decimal, never JS numbers — floating point
    // turns a 3002.40 commission into 3002.3999999999996.
    const { Decimal } = Prisma;
    const ZERO = new Decimal(0);

    // `sale.price` is the price of ONE card, so every line is price * quantity.
    // The SQL this replaced summed price alone and under-reported every
    // multi-copy sale.
    const totals = new Map();
    for (const sale of sales) {
      const entry =
        totals.get(sale.collectionid) ??
        { sales: ZERO, commission: ZERO, outstanding: ZERO };
      const lineTotal = sale.price.mul(sale.quantity);
      entry.sales = entry.sales.add(lineTotal);
      entry.commission = entry.commission.add(lineTotal.mul(sale.percent));
      // Owed is per-sale settlement now, not sales minus lump payments: the
      // ledger records history, `paidamount` records truth.
      entry.outstanding = entry.outstanding.add(saleRemaining(sale));
      totals.set(sale.collectionid, entry);
    }

    const paidByCollection = new Map(
      payments.map((p) => [p.collectionid, p._sum.ammount ?? ZERO])
    );
    const nameByCollection = new Map(
      collections.map((c) => [c.id, c.player?.name ?? null])
    );

    const rows = [...totals.entries()].map(([collectionid, t]) => {
      const paid = paidByCollection.get(collectionid) ?? ZERO;
      return {
        name: nameByCollection.get(collectionid) ?? null,
        collectionid,
        sales: t.sales.toFixed(2),
        commission: t.commission.toFixed(2),
        payments: paid.toFixed(2),
        outstanding: t.outstanding.toFixed(2),
      };
    });

    return res.status(200).json(rows);
  })
);

// --------------------------------------------------------------------------
// Customer reservations
// --------------------------------------------------------------------------

const ORDER_LINE_INCLUDE = {
  card: {
    include: {
      cardgeneral: true,
      cardcondition: { select: { name: true } },
      cardlanguage: { select: { name: true } },
    },
  },
  // The pulled flags, to tell copies still on Home's prepare queue from the
  // ones already in the bag; ids so the bag can be split before acting on it.
  cardplacement: { select: { id: true, pulled: true } },
};

// How a line got into its order (cart / autobuy / match / counter). Lines
// from before `origin` was recorded: one linked to a wish was an auto-buy.
function lineOrigin(line) {
  return line.origin ?? (line.wishlistid ? "autobuy" : null);
}

// A customer's pending bag as Pedidos shows it: only the units already
// pulled. Copies still waiting are on Home's prepare queue and are left out
// here — counted in `waiting` so the screen can say so, never listed or
// charged. Counter bags and closed orders are shown whole.
function readyPart(order) {
  if (order.status !== "pending" || order.playerid == null) return order;
  return {
    ...order,
    orderline: order.orderline
      .map((line) => ({ ...line, quantity: readyQuantity(line) }))
      .filter((line) => line.quantity > 0),
  };
}

function waitingCount(order) {
  if (order.status !== "pending" || order.playerid == null) return 0;
  return order.orderline.reduce(
    (n, line) => n + (line.cardplacement ?? []).filter((pl) => !pl.pulled).length,
    0
  );
}

function describeOrder(whole) {
  const order = readyPart(whole);
  return {
    id: order.id,
    status: order.status,
    created: order.created,
    expires: order.expires,
    closed: order.closed,
    // Delivery and charging are separate steps: completed = delivered.
    paidat: order.paidat,
    delivered: order.status === "completed",
    paid: order.paidat != null,
    pickupbox: order.pickupbox ?? null,
    player: order.player
      ? { id: order.player.id, name: order.player.name }
      : null,
    lines: order.orderline.map((line) => ({
      id: line.id,
      cardid: line.cardid,
      quantity: line.quantity,
      price: line.price,
      pricepesos: line.pricepesos,
      kind: line.kind,
      origin: lineOrigin(line),
      ...lineDisplay(line),
      condition: line.card?.cardcondition?.name ?? null,
      language: line.card?.cardlanguage?.name ?? null,
    })),
    // Withdrawals are the customer's own cards going home, so they add nothing
    // to what is owed.
    total: order.orderline
      .filter((line) => line.kind !== "withdrawal")
      .reduce((sum, line) => sum + Number(line.price) * line.quantity, 0)
      .toFixed(2),
    totalpesos: totalPesosOf(order),
    // Copies of this bag still on Home's prepare queue (not in `lines`).
    waiting: waitingCount(whole),
  };
}

// The peso total only exists when EVERY charged line carries a peso snapshot:
// a part-dollar, part-peso sum would read as the whole order and undercharge.
// Older orders (from before the rate existed) therefore show dollars only.
function totalPesosOf(order) {
  const charged = order.orderline.filter((line) => line.kind !== "withdrawal");
  if (!charged.length || charged.some((line) => line.pricepesos == null)) {
    return null;
  }
  return charged.reduce(
    (sum, line) => sum + Number(line.pricepesos) * line.quantity,
    0
  );
}

// The shop's queue. `?status=` filters; pending first by default.
router.get(
  "/order",
  asyncHandler(async (req, res) => {
    const prisma = req.prisma;
    await releaseExpiredOrders(prisma);

    const where = {};
    if (typeof req.query.status === "string") where.status = req.query.status;

    const orders = await prisma.order.findMany({
      where,
      include: {
        orderline: { include: ORDER_LINE_INCLUDE },
        player: { select: { id: true, name: true } },
      },
      orderBy: [{ status: "asc" }, { created: "asc" }],
    });

    // A customer bag with nothing pulled yet has nothing to hand over: all of
    // it is on Home's prepare queue, so it is not listed here.
    const described = orders
      .map(describeOrder)
      .filter(
        (o) => !(o.status === "pending" && o.player && o.lines.length === 0)
      );
    return res.status(200).json(described);
  })
);

// --------------------------------------------------------------------------
// Handing an order over and charging for it.
//
// Two separate steps, in either order (2026-11-30): DELIVER (the cards leave
// the shop — stock drops and the sale rows that pay each consignor are
// written; `status` becomes completed) and CHARGE (the customer pays, cash or
// credit; `paidat` is stamped). An order is finished when both are done; until
// then it stays on Pedidos. The till (a counter bag) still does both at once
// through /complete.
//
// Charging before delivering freezes the bag: the copies still on Home's
// prepare queue are split off first (exactly as delivering does), so what was
// paid for is exactly what will be handed over, and a paid bag accepts no new
// cards, cannot lose any and never expires.
// --------------------------------------------------------------------------

// The order with everything delivering or charging it needs.
function checkoutOrder(prisma, id) {
  return prisma.order.findUnique({
    where: { id },
    include: {
      orderline: {
        include: {
          card: {
            include: {
              cardgeneral: {
                select: {
                  name: true,
                  cardsetcode: true,
                  cardsetname: true,
                  image: true,
                },
              },
              collection: { select: { percent: true } },
            },
          },
          // Which physical copies are in the bag, so the right ones are the
          // ones removed.
          cardplacement: { select: { id: true, pulled: true } },
        },
      },
    },
  });
}

// What is handed over / charged. On a pending customer bag only the copies
// already pulled — the rest stay reserved on Home's prepare queue and are
// moved into a fresh pending order when the bag is delivered or charged. A
// delivered order is already exactly what left the shop.
function checkoutLines(order) {
  if (order.playerid == null || order.status !== "pending") {
    return order.orderline.filter((line) => line.quantity > 0);
  }
  return order.orderline
    .map((line) => ({
      ...line,
      quantity: readyQuantity(line),
      cardplacement: line.cardplacement.filter((pl) => pl.pulled),
    }))
    .filter((line) => line.quantity > 0);
}

// What the customer is charged for: everything but their own cards going home.
function chargeTotal(lines) {
  return lines
    .filter((line) => line.kind !== "withdrawal")
    .reduce(
      (sum, line) => sum.add(new Prisma.Decimal(line.price).mul(line.quantity)),
      CREDIT_ZERO
    );
}

// The checks before delivering a pending order: something to hand over, and
// the stock still there (a counter sale of the same card does not know about
// holds). Returns an error response body, or null when good to go.
function deliverProblem(order, lines) {
  if (order.status !== "pending") {
    return [400, { message: messages.ORDER_NOT_PENDING }];
  }
  if (!lines.length) {
    return [409, { message: messages.ORDER_STILL_PREPARING }];
  }
  const short = lines.find(
    (line) => !line.card || line.quantity > line.card.quantity
  );
  if (short) {
    return [
      400,
      {
        message: messages.ORDER_NOT_ENOUGH_STOCK,
        card: {
          id: short.cardid,
          name: short.card?.cardgeneral?.name ?? null,
          available: short.card?.quantity ?? 0,
        },
      },
    ];
  }
  return null;
}

// Hand the cards over: a real sale, written through the same service the
// counter uses, so the consignor is owed their share exactly as if it had been
// sold over the counter. Stock is only decremented here — a reservation never
// touched it.
async function deliverInTx(tx, order, lines, today) {
  await splitOffUnpulled(tx, order);
  for (const line of lines) {
    const placementIds = line.cardplacement.map((pl) => pl.id);
    // Freeze the card's identity onto the line before recordSale/
    // recordWithdrawal can delete a sold-out card's stock row — otherwise the
    // SET NULL takes the line's name and set with it.
    await tx.orderline.update({
      where: { id: line.id },
      data: cardSnapshot(line.card),
    });
    if (line.kind === "withdrawal") {
      // The customer's own consigned card going home. No sale row, because
      // there is no buyer and nobody to pay out — writing one would credit the
      // owner for buying their own card.
      await recordWithdrawal(tx, {
        card: line.card,
        quantity: line.quantity,
        placementIds,
      });
    } else {
      await recordSale(tx, {
        card: line.card,
        quantity: line.quantity,
        price: Number(line.price),
        // The frozen commission base (a floored rare's real price).
        baseprice: line.baseprice != null ? Number(line.baseprice) : null,
        date: today,
        placementIds,
      });
    }
  }
  await tx.order.update({
    where: { id: order.id },
    data: {
      status: "completed",
      closed: today,
      // Nothing to charge (all of it was the customer's own cards going
      // home): delivering it is the whole job.
      ...(order.paidat == null && chargeTotal(lines).lte(0)
        ? { paidat: today }
        : {}),
    },
  });
}

// Charge the order: stamp it paid and, with `payWithCredit`, settle the whole
// bill on the buyer's credit — store credit, then sale money oldest first, and
// any shortfall takes store credit negative. Returns the split for the till,
// or null on a cash charge.
async function chargeInTx(tx, order, lines, payWithCredit, today, split = true) {
  // Charging a bag not yet delivered freezes it to what is in it now. (Not
  // when the caller has just delivered it — that already split it.)
  if (split && order.status === "pending") await splitOffUnpulled(tx, order);

  let settlement = null;
  const total = chargeTotal(lines);
  if (payWithCredit && total.gt(0)) {
    const collection = await tx.collection.findFirst({
      where: { playerid: order.playerid, active: true },
      select: { id: true },
    });
    if (collection) {
      const used = await consumeCredit(tx, collection.id, total, today);
      // Record the split on the order so the customer's history can show what
      // this purchase cost in cash vs credit, instead of a loose "used credit"
      // event floating beside it.
      await tx.order.update({
        where: { id: order.id },
        data: { creditused: used },
      });
      settlement = {
        creditused: used.toFixed(2),
        cashdue: total.sub(used).toFixed(2),
      };
    }
  }
  await tx.order.update({ where: { id: order.id }, data: { paidat: today } });
  return settlement;
}

// Load + basic checks shared by the three routes. Sends the error itself and
// returns null when the request cannot go on.
async function loadForCheckout(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(400).json({ message: messages.PARAMETERS_ERROR });
    return null;
  }
  const order = await checkoutOrder(req.prisma, parseInt(req.params.orderId, 10));
  if (!order) {
    res.status(404).json({ message: messages.ORDER_NOT_FOUND });
    return null;
  }
  return order;
}

// The till: a counter sale is handed over and paid on the spot, so it does
// both steps at once. (Pedidos uses /deliver and /charge separately.)
router.post(
  "/order/:orderId/complete",
  [check("orderId").isNumeric()],
  asyncHandler(async (req, res) => {
    const order = await loadForCheckout(req, res);
    if (!order) return;
    if (order.paidat != null) {
      return res.status(400).json({ message: messages.ORDER_ALREADY_PAID });
    }
    const lines = checkoutLines(order);
    const problem = deliverProblem(order, lines);
    if (problem) return res.status(problem[0]).json(problem[1]);

    // Paying with store credit needs a customer to owe money to; a counter
    // bag has nobody behind it.
    const payWithCredit = req.body?.paywithcredit === true;
    if (payWithCredit && !order.playerid) {
      return res.status(400).json({ message: messages.CREDIT_NOT_YOURS });
    }

    const today = nowSeconds();
    const settlement = await req.prisma.$transaction(async (tx) => {
      await deliverInTx(tx, order, lines, today);
      return chargeInTx(tx, order, lines, payWithCredit, today, false);
    });

    // Nothing was charged if the whole bag was the customer's own cards going
    // home, so do not claim it was.
    const chargedForAnything = lines.some((line) => line.kind !== "withdrawal");
    return res.status(200).json({
      message: chargedForAnything
        ? messages.ORDER_COMPLETED
        : messages.ORDER_HANDED_OVER,
      ...(settlement ?? {}),
    });
  })
);

// Hand a customer's order over, charged or not. An unpaid delivered order
// stays on Pedidos marked "Falta cobrar".
router.post(
  "/order/:orderId/deliver",
  [check("orderId").isNumeric()],
  asyncHandler(async (req, res) => {
    const order = await loadForCheckout(req, res);
    if (!order) return;
    const lines = checkoutLines(order);
    const problem = deliverProblem(order, lines);
    if (problem) return res.status(problem[0]).json(problem[1]);

    await req.prisma.$transaction((tx) =>
      deliverInTx(tx, order, lines, nowSeconds())
    );
    const chargedForAnything = lines.some((line) => line.kind !== "withdrawal");
    return res.status(200).json({
      message: !chargedForAnything
        ? messages.ORDER_HANDED_OVER
        : order.paidat != null
        ? messages.ORDER_COMPLETED
        : messages.ORDER_DELIVERED_UNPAID,
    });
  })
);

// Charge a customer's order, delivered or not. Body: { paywithcredit }.
// An order paid but not yet delivered stays on Pedidos marked "Falta
// entregar".
router.post(
  "/order/:orderId/charge",
  [check("orderId").isNumeric()],
  asyncHandler(async (req, res) => {
    const order = await loadForCheckout(req, res);
    if (!order) return;
    if (order.paidat != null) {
      return res.status(400).json({ message: messages.ORDER_ALREADY_PAID });
    }
    if (order.status !== "pending" && order.status !== "completed") {
      return res.status(400).json({ message: messages.ORDER_NOT_PENDING });
    }
    const lines = checkoutLines(order);
    if (!lines.length) {
      return res.status(409).json({ message: messages.ORDER_STILL_PREPARING });
    }
    const payWithCredit = req.body?.paywithcredit === true;
    if (payWithCredit && !order.playerid) {
      return res.status(400).json({ message: messages.CREDIT_NOT_YOURS });
    }

    const settlement = await req.prisma.$transaction((tx) =>
      chargeInTx(tx, order, lines, payWithCredit, nowSeconds())
    );
    return res.status(200).json({
      message:
        order.status === "completed"
          ? messages.ORDER_COMPLETED
          : messages.ORDER_PAID_UNDELIVERED,
      ...(settlement ?? {}),
    });
  })
);


// Which pick-up box the order's bag is in — free text, set from Pedidos.
// Body: { pickupbox }; an empty string clears it.
router.put(
  "/order/:orderId/pickupbox",
  [check("orderId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    if (typeof req.body?.pickupbox !== "string") {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const pickupbox = req.body.pickupbox.trim().slice(0, 100) || null;
    try {
      const updated = await req.prisma.order.update({
        where: { id: parseInt(req.params.orderId, 10) },
        data: { pickupbox },
        select: { pickupbox: true },
      });
      return res.status(200).json(updated);
    } catch (e) {
      if (e?.code === "P2025") {
        return res.status(404).json({ message: messages.ORDER_NOT_FOUND });
      }
      throw e;
    }
  })
);

// An order with what splitOffUnpulled needs: its lines and their copies'
// pulled flags.
function bagWithPlacements(db, orderId) {
  return db.order.findUnique({
    where: { id: orderId },
    include: {
      orderline: {
        include: { cardplacement: { select: { id: true, pulled: true } } },
      },
    },
  });
}

// Take ONE card out of a pending order, leaving the rest of the bag alone.
//
// The line's copies go back on sale: their placements are unlinked (each
// still remembers its exact pocket or position), and any copy somebody had
// physically pulled lands on the refile panel so it gets walked back to its
// place. The order's total needs no bookkeeping — it is always computed from
// the lines that remain. Removing the last line cancels the order outright:
// an empty bag is not an order, it is a cancellation that went line by line.
router.delete(
  "/order/:orderId/line/:lineId",
  [check("orderId").isNumeric(), check("lineId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const orderId = parseInt(req.params.orderId, 10);
    const lineId = parseInt(req.params.lineId, 10);

    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order) {
      return res.status(404).json({ message: messages.ORDER_NOT_FOUND });
    }
    if (order.status !== "pending") {
      return res.status(400).json({ message: messages.ORDER_NOT_PENDING });
    }
    // A paid bag is frozen: what was charged is what gets handed over.
    if (order.paidat != null) {
      return res.status(400).json({ message: messages.ORDER_ALREADY_PAID });
    }
    const line = await prisma.orderline.findFirst({
      where: { id: lineId, orderid: orderId },
      include: { cardplacement: { select: { id: true, pulled: true } } },
    });
    if (!line) {
      return res.status(404).json({ message: messages.ORDER_NOT_FOUND });
    }
    // Pedidos only lists what is already in the bag; a line whose copies all
    // still wait on the prepare queue is not removable from here.
    if (order.playerid != null && readyQuantity(line) === 0) {
      return res.status(409).json({ message: messages.ORDER_STILL_PREPARING });
    }

    // Where the pulled copies have to go back — read before unlinking, the
    // same order of operations as a full cancellation.
    const placements = await prisma.cardplacement.findMany({
      where: { orderlineid: lineId, pulled: true },
      include: {
        storage: {
          select: {
            id: true,
            name: true,
            storename: true,
            type: true,
            player: { select: { name: true } },
          },
        },
        card: {
          include: { cardgeneral: { select: { name: true, cardsetcode: true } } },
        },
      },
    });
    const refile = placements.map((pl) => ({
      placementid: pl.id,
      cardid: pl.cardid,
      name: pl.card?.cardgeneral?.name ?? null,
      cardsetcode: pl.card?.cardgeneral?.cardsetcode ?? null,
      storageid: pl.storage?.id ?? null,
      storagename: storeDisplayName(pl.storage),
      storagetype: pl.storage?.type ?? null,
      page: pl.page,
      pocket: pl.pocket,
      depth: pl.depth,
      sequence: pl.sequence,
    }));

    const cancelled = await prisma.$transaction(async (tx) => {
      await tx.cardplacement.updateMany({
        where: { orderlineid: lineId, pulled: true },
        data: { needsrefile: true },
      });
      // Copies of this card still waiting on the prepare queue stay reserved:
      // the line shrinks to them instead of going away. Same bag, so the
      // customer keeps a single pick-up.
      const waiting = line.quantity - readyQuantity(line);
      if (order.playerid != null && waiting > 0) {
        await tx.cardplacement.updateMany({
          where: { orderlineid: lineId, pulled: true },
          data: { orderlineid: null, pulled: false },
        });
        await tx.orderline.update({
          where: { id: lineId },
          data: { quantity: waiting },
        });
        return false;
      }
      await tx.cardplacement.updateMany({
        where: { orderlineid: lineId },
        data: { orderlineid: null, pulled: false },
      });
      await tx.orderline.delete({ where: { id: lineId } });

      const remaining = await tx.orderline.count({
        where: { orderid: orderId },
      });
      if (remaining === 0) {
        await tx.order.update({
          where: { id: orderId },
          data: { status: "cancelled", closed: nowSeconds() },
        });
        return true;
      }
      return false;
    });

    return res.status(200).json({
      message: cancelled ? messages.ORDER_CANCELLED : messages.LINE_REMOVED,
      refile,
      ordercancelled: cancelled,
    });
  })
);

// Cancel a reservation on the customer's behalf, releasing the stock.
router.post(
  "/order/:orderId/cancel",
  [check("orderId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const id = parseInt(req.params.orderId, 10);

    const order = await prisma.order.findUnique({ where: { id } });
    if (!order) {
      return res.status(404).json({ message: messages.ORDER_NOT_FOUND });
    }
    if (order.status !== "pending") {
      return res.status(400).json({ message: messages.ORDER_NOT_PENDING });
    }
    // A paid bag is frozen: what was charged is what gets handed over.
    if (order.paidat != null) {
      return res.status(400).json({ message: messages.ORDER_ALREADY_PAID });
    }

    // Cancelling from Pedidos cancels the bag the shop can see: what is
    // already pulled. Copies still waiting on the prepare queue stay reserved
    // (moved to a fresh bag below), so a customer bag with nothing pulled has
    // nothing to cancel here.
    const whole = await bagWithPlacements(prisma, id);
    if (
      order.playerid != null &&
      !whole.orderline.some((line) => readyQuantity(line) > 0)
    ) {
      return res.status(409).json({ message: messages.ORDER_STILL_PREPARING });
    }

    // Read the addresses before clearing them — this is the list of where each
    // card has to go back.
    const refile = await refileInstructions(prisma, id);

    await prisma.$transaction(async (tx) => {
      await splitOffUnpulled(tx, whole);
      // Flag before unlinking: the flag is what keeps these cards on the home
      // page's refile panel until somebody has physically put them back, and
      // the where-clause needs the link that refileOrder is about to clear.
      await tx.cardplacement.updateMany({
        // Only copies somebody physically took out; an unpulled reservation
        // never left its pocket.
        where: { orderline: { orderid: id }, pulled: true },
        data: { needsrefile: true },
      });
      await refileOrder(tx, id);
      // Freeze the cards onto the lines: a cancelled order is history too, and
      // its refiled cards can later sell out and be deleted.
      await snapshotOrderLines(tx, id);
      await tx.order.update({
        where: { id },
        data: { status: "cancelled", closed: nowSeconds() },
      });
    });

    return res.status(200).json({ message: messages.ORDER_CANCELLED, refile });
  })
);

// ---------------------------------------------------------------------------
// Counter sales: the bag on the till.
//
// A walk-in sale is the same lifecycle as a reservation — cards move from
// their containers into a bag, completing writes the sale rows that credit
// each card's owner, cancelling refiles — except there is no customer account
// behind it. One counter bag is open at a time; it IS the sale in progress.
// ---------------------------------------------------------------------------

async function openCounterBag(prisma) {
  return prisma.order.findFirst({
    where: { playerid: null, status: "pending" },
    include: {
      orderline: { include: ORDER_LINE_INCLUDE },
      player: { select: { id: true, name: true } },
    },
    orderBy: { created: "asc" },
  });
}

// What the till sees for a name: each stock row with its physical copies.
//
// The storefront's search answers "how many can be bought"; the till needs
// "which copy is in my hand" — the person has already pulled a card out of a
// binder, and ringing up the wrong copy leaves the shelf lying about what it
// holds. So every row carries its sellable placements (filed in a for-sale
// container, not in a bag), each with the address to match against the real
// card, and the owner so staff see whose consignment they are selling.
//
// EVERY copy in the system is listed (2026-11-30), not only the sellable ones:
// staff asking "do we have it?" want the answer even when the copy is in a
// retired container, a customer's bag, or an unapproved/inactive collection.
// Each copy says whether it can be rung up (`sellable`) and, if not, why
// (`blocked`: bagged | state | unapproved | inactive); the till only offers
// "Añadir" on sellable ones.
router.get(
  "/countersale/search",
  [check("name").trim().isLength({ min: 2 })],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const name = String(req.query.name).trim();

    await releaseExpiredOrders(prisma);

    const cards = await prisma.card.findMany({
      where: {
        cardgeneral: { name: { contains: name, mode: "insensitive" } },
      },
      include: {
        cardgeneral: true,
        cardcondition: { select: { name: true } },
        cardlanguage: { select: { name: true } },
        collection: {
          select: { active: true, player: { select: { name: true } } },
        },
        cardplacement: { include: LOCATION_INCLUDE },
      },
      orderBy: [{ id: "asc" }],
      // The till types a name, not a category — a match this wide means the
      // query was too short to be useful anyway.
      take: 60,
    });

    const { reserved, offSale } = await availabilityFor(prisma, cards);

    // Why a copy cannot be rung up, or null when it can. The card-level
    // reasons first: they apply to every copy of the row.
    const blockedFor = (card, location) => {
      if (!card.collection?.active) return "inactive";
      if (!card.approved) return "unapproved";
      if (location?.bagged) return "bagged";
      if (location && location.state !== "for_sale") return "state";
      return null;
    };

    return res.status(200).json({
      cards: cards
        .map((card) => ({
          id: card.id,
          name: card.cardgeneral?.name ?? null,
          image: card.cardgeneral?.image ?? null,
          cardsetcode: card.cardgeneral?.cardsetcode ?? null,
          cardsetname: card.cardgeneral?.cardsetname ?? null,
          collectornumber: card.cardgeneral?.collectornumber ?? null,
          variant: card.variant,
          condition: card.cardcondition?.name ?? null,
          language: card.cardlanguage?.name ?? null,
          owner: card.collection?.player?.name ?? null,
          price: card.price,
          sellable: blockedFor(card, null) === null,
          // Unfiled stock (no placement) of a row that cannot be sold reads
          // as "not for sale" rather than "no location".
          blocked: blockedFor(card, null),
          available:
            blockedFor(card, null) === null
              ? availableOf(card, reserved, offSale)
              : 0,
          copies: sortLocations(card.cardplacement.map(describeLocation)).map(
            (location) => {
              const blocked = blockedFor(card, location);
              return { ...location, sellable: blocked === null, blocked };
            }
          ),
        }))
        // Sellable copies first, so the one to ring up is at the top.
        .map((row) => ({
          ...row,
          copies: [
            ...row.copies.filter((c) => c.sellable),
            ...row.copies.filter((c) => !c.sellable),
          ],
        }))
        // A row with no copies at all and no stock is a ghost.
        .filter((row) => row.copies.length > 0 || row.available > 0),
    });
  })
);

// The sale in progress, or null when the till is clear.
router.get(
  "/countersale",
  asyncHandler(async (req, res) => {
    const prisma = req.prisma;
    await releaseExpiredOrders(prisma);
    const bag = await openCounterBag(prisma);
    return res.status(200).json(bag ? describeOrder(bag) : null);
  })
);

// Ring one copy up: into the bag, off availability.
router.post(
  "/countersale/add",
  [check("cardid").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const cardid = parseInt(req.body.cardid, 10);

    await releaseExpiredOrders(prisma);

    const card = await prisma.card.findFirst({
      where: { id: cardid, approved: true, collection: { active: true } },
      include: { cardgeneral: { select: { name: true } } },
    });
    if (!card) {
      return res.status(404).json({ message: messages.CARD_NOT_FOUND });
    }
    const { reserved, offSale } = await availabilityFor(prisma, [card]);
    if (availableOf(card, reserved, offSale) < 1) {
      return res.status(400).json({ message: messages.ORDER_NOT_ENOUGH_STOCK });
    }

    await prisma.$transaction(async (tx) => {
      let bag = await tx.order.findFirst({
        where: { playerid: null, status: "pending" },
        orderBy: { created: "asc" },
      });
      if (!bag) {
        // No expiry: the bag lives exactly as long as the sale conversation.
        bag = await tx.order.create({
          data: { playerid: null, status: "pending", created: nowSeconds() },
        });
      }

      // Sold at today's price — a counter sale has no earlier quote to honour.
      const line = await tx.orderline.findFirst({
        where: { orderid: bag.id, cardid: card.id },
      });
      let lineId;
      if (line) {
        await tx.orderline.update({
          where: { id: line.id },
          data: { quantity: line.quantity + 1 },
        });
        lineId = line.id;
      } else {
        const created = await tx.orderline.create({
          data: {
            orderid: bag.id,
            cardid: card.id,
            quantity: 1,
            price: card.price ?? 0,
            pricepesos: toPesos(card.price ?? 0, await exchangeRate(tx)),
            baseprice: card.baseprice ?? null,
            kind: "purchase",
            origin: "counter",
          },
        });
        lineId = created.id;
      }

      // The caller may name the copy actually pulled off the shelf; otherwise
      // take the first not already in a bag.
      const wanted = req.body.placementid
        ? await tx.cardplacement.findFirst({
            where: {
              id: parseInt(req.body.placementid, 10),
              cardid: card.id,
              orderlineid: null,
            },
          })
        : await tx.cardplacement.findFirst({
            where: { cardid: card.id, orderlineid: null },
            orderBy: [
              { page: "asc" },
              { pocket: "asc" },
              { sequence: "asc" },
              { id: "asc" },
            ],
          });
      if (wanted) {
        await tx.cardplacement.update({
          where: { id: wanted.id },
          // The till rings up a card the person is holding, so it is pulled
          // by definition.
          data: { orderlineid: lineId, pulled: true },
        });
      }
    });

    const bag = await openCounterBag(prisma);
    return res.status(201).json(describeOrder(bag));
  })
);

// ---------------------------------------------------------------------------
// The refile queue: cards out of cancelled or expired bags, physically waiting
// to be put back where their coordinates say.
// ---------------------------------------------------------------------------

router.get(
  "/refile",
  asyncHandler(async (req, res) => {
    const prisma = req.prisma;
    const placements = await prisma.cardplacement.findMany({
      where: { needsrefile: true },
      include: {
        storage: {
          select: {
            id: true,
            name: true,
            storename: true,
            type: true,
            player: { select: { name: true } },
          },
        },
        card: {
          include: {
            cardgeneral: { select: { name: true, cardsetcode: true } },
          },
        },
      },
      orderBy: [{ storageid: "asc" }, { page: "asc" }, { sequence: "asc" }],
    });
    return res.status(200).json(
      placements.map((pl) => ({
        placementid: pl.id,
        cardid: pl.cardid,
        name: pl.card?.cardgeneral?.name ?? null,
        cardsetcode: pl.card?.cardgeneral?.cardsetcode ?? null,
        storageid: pl.storage?.id ?? null,
        storagename: storeDisplayName(pl.storage),
        storagetype: pl.storage?.type ?? null,
        page: pl.page,
        pocket: pl.pocket,
        depth: pl.depth,
        sequence: pl.sequence,
      }))
    );
  })
);

// The cards listed are physically back in their pockets; stop showing them.
router.post(
  "/refile/done",
  asyncHandler(async (req, res) => {
    const prisma = req.prisma;
    const ids = Array.isArray(req.body.placementids)
      ? req.body.placementids.map((v) => parseInt(v, 10)).filter(Number.isInteger)
      : [];
    if (!ids.length) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    await prisma.cardplacement.updateMany({
      where: { id: { in: ids }, needsrefile: true },
      data: { needsrefile: false },
    });
    return res.status(200).json({ message: messages.REFILE_CLEARED });
  })
);

// Where the cards in an order belong, so a bag can be emptied back onto the
// shelves. Readable before cancelling, so the shop can see what it is in for.
router.get(
  "/order/:orderId/refile",
  [check("orderId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    return res
      .status(200)
      .json(await refileInstructions(prisma, parseInt(req.params.orderId, 10)));
  })
);

// Give a customer more time rather than making them re-reserve.
router.post(
  "/order/:orderId/extend",
  [check("orderId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const id = parseInt(req.params.orderId, 10);

    const order = await prisma.order.findUnique({ where: { id } });
    if (!order) {
      return res.status(404).json({ message: messages.ORDER_NOT_FOUND });
    }
    if (order.status !== "pending") {
      return res.status(400).json({ message: messages.ORDER_NOT_PENDING });
    }
    // A paid bag is frozen: what was charged is what gets handed over.
    if (order.paidat != null) {
      return res.status(400).json({ message: messages.ORDER_ALREADY_PAID });
    }

    const updated = await prisma.order.update({
      where: { id },
      data: { expires: expiryFromNow() },
    });
    return res.status(200).json({ expires: updated.expires });
  })
);

// --------------------------------------------------------------------------
// Wishlist demand
// --------------------------------------------------------------------------

// What customers are asking for, most-wanted first. This is the list to read
// before taking cards on consignment.
//
// "In stock" has to mean "satisfies what someone actually asked for", not
// merely "same name": two customers wanting the same card can have completely
// different version, language and grade constraints, so a shelf copy may
// satisfy one of them and neither of the others.
router.get(
  "/wishlist",
  asyncHandler(async (req, res) => {
    const prisma = req.prisma;

    const entries = await prisma.wishlist.findMany({
      include: { player: { select: { id: true, name: true } } },
    });
    if (!entries.length) return res.status(200).json([]);

    const names = [...new Set(entries.map((e) => e.name))];

    const cards = await prisma.card.findMany({
      where: {
        collection: { active: true },
        cardgeneral: { name: { in: names, mode: "insensitive" } },
      },
      select: {
        id: true,
        quantity: true,
        scryfallid: true,
        languageid: true,
        conditionid: true,
        cardgeneral: { select: { name: true } },
      },
    });

    const cardsByName = new Map();
    for (const card of cards) {
      const key = (card.cardgeneral?.name ?? "").toLowerCase();
      if (!cardsByName.has(key)) cardsByName.set(key, []);
      cardsByName.get(key).push(card);
    }

    const byName = new Map();
    for (const entry of entries) {
      const key = entry.name.toLowerCase();
      if (!byName.has(key)) {
        byName.set(key, {
          name: entry.name,
          wanted: 0,
          wanters: [],
          unsatisfied: [],
          inStock: 0,
        });
      }
      const row = byName.get(key);
      row.wanted++;
      row.wanters.push(entry.player?.name ?? null);

      const satisfying = (cardsByName.get(key) ?? []).filter((card) =>
        matchesWishlist(entry, card)
      );
      if (satisfying.length) {
        row.inStock += satisfying.reduce((n, card) => n + card.quantity, 0);
      } else {
        // Someone wants this and nothing on the shelf fits their filters —
        // the case worth acting on.
        row.unsatisfied.push(entry.player?.name ?? null);
      }
    }

    const rows = [...byName.values()].sort(
      (a, b) => b.unsatisfied.length - a.unsatisfied.length || b.wanted - a.wanted
    );

    return res.status(200).json(rows);
  })
);

// --------------------------------------------------------------------------
// Wishlist matches and pick-up bags
// --------------------------------------------------------------------------

// Cards in stock that satisfy somebody's wishlist, grouped by customer — the
// shop's to-do list of bags to fill. Written by scripts/matchWishlists.mjs.
router.get(
  "/match",
  asyncHandler(async (req, res) => {
    const prisma = req.prisma;

    // How many copies of each wished-for card are already in that customer's
    // bag, so the queue can say "wants 3, one already set aside" rather than
    // leaving the shop to count.
    const baggedByPlayerAndName = new Map();
    {
      const lines = await prisma.orderline.findMany({
        where: { order: { status: "pending" } },
        include: {
          order: { select: { playerid: true } },
          card: { include: { cardgeneral: { select: { name: true } } } },
        },
      });
      for (const line of lines) {
        const key = `${line.order.playerid}:${(
          line.card?.cardgeneral?.name ?? ""
        ).toLowerCase()}`;
        baggedByPlayerAndName.set(
          key,
          (baggedByPlayerAndName.get(key) ?? 0) + line.quantity
        );
      }
    }

    const found = await prisma.wishlistmatch.findMany({
      where: { resolved: null },
      include: {
        wishlist: {
          include: { player: { select: { id: true, name: true } } },
        },
        card: {
          include: {
            cardgeneral: true,
            cardcondition: { select: { name: true } },
            cardlanguage: { select: { name: true } },
            collection: { select: { id: true, playerid: true } },
            // Where to actually go and get it.
            cardplacement: { include: LOCATION_INCLUDE },
          },
        },
      },
      orderBy: [{ playerid: "asc" }, { found: "asc" }],
    });

    // What is ACTUALLY free right now, not what was free when the match was
    // found. A match is a snapshot: between matcher runs the copies can be
    // bagged for someone else, sold at the counter, or ride their container
    // home. The queue has to say so, or it offers work that ends in "not
    // enough stock" at the shelf.
    const matchedCards = found.map((m) => m.card).filter(Boolean);
    const { reserved, offSale } = await availabilityFor(prisma, matchedCards);

    // Group by customer: the unit of work is "fill this person's bag", not
    // "act on this one card".
    const byPlayer = new Map();
    for (const match of found) {
      const player = match.wishlist?.player;
      if (!byPlayer.has(match.playerid)) {
        byPlayer.set(match.playerid, {
          playerid: match.playerid,
          name: player?.name ?? null,
          matches: [],
        });
      }
      byPlayer.get(match.playerid).matches.push({
        id: match.id,
        kind: match.kind,
        found: match.found,
        wishlistid: match.wishlistid,
        wanted: match.wishlist?.name ?? null,
        // How many they asked for, and how many are already put by.
        wantedQuantity: match.wishlist?.quantity ?? 1,
        baggedQuantity:
          baggedByPlayerAndName.get(
            `${match.playerid}:${(match.wishlist?.name ?? "").toLowerCase()}`
          ) ?? 0,
        cardid: match.cardid,
        name: match.card?.cardgeneral?.name ?? null,
        cardsetcode: match.card?.cardgeneral?.cardsetcode ?? null,
        image: match.card?.cardgeneral?.image ?? null,
        variant: match.card?.variant ?? null,
        condition: match.card?.cardcondition?.name ?? null,
        language: match.card?.cardlanguage?.name ?? null,
        price: match.card?.price ?? null,
        available: match.card
          ? availableOf(match.card, reserved, offSale)
          : 0,
        // Every copy's whereabouts, nearest-to-hand first. A copy already in
        // someone else's bag is flagged rather than hidden, so the shop is not
        // sent looking for it in a pocket it has left.
        //
        // A withdrawal is the customer taking THEIR card home. It comes out of
        // one of THEIR OWN containers that the shop is physically holding — a
        // for_sale one — never the shop's display of someone else's identical
        // copy, and never a container the customer already took home (released)
        // or has not brought in yet (returning). A purchase, by contrast, is
        // offered every location the card can be pulled from.
        locations: sortLocations(
          (match.card?.cardplacement ?? [])
            .filter(
              (pl) =>
                match.kind !== "withdrawal" ||
                (pl.storage?.playerid === match.playerid &&
                  pl.storage?.state === "for_sale")
            )
            .map(describeLocation)
        ),
      });
    }

    return res.status(200).json([...byPlayer.values()]);
  })
);

// Put a matched card in the customer's pick-up bag.
//
// The bag IS their open pending order: "awaiting pickup and payment" is
// precisely what a pending order already means, so this appends to it rather
// than inventing a parallel concept. Reserving is what takes the card out of
// everyone else's availability; stock only drops when the order completes.
//
// The wishlist entry goes away, because it has been answered.
router.post(
  "/match/:matchId/setaside",
  [check("matchId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const id = parseInt(req.params.matchId, 10);

    try {
      // The caller may name the copy they actually took; otherwise the first
      // not already in a bag is taken. Working the queue means the card is in
      // somebody's hand right now, so it is pulled by definition.
      await setAsideMatch(prisma, id, req.body.placementid, { pulled: true });
    } catch (err) {
      if (err instanceof MatchError) {
        return res.status(err.status).json({ message: err.message });
      }
      throw err;
    }

    return res.status(200).json({ message: messages.MATCH_SET_ASIDE });
  })
);

// Not this one — leave the wishlist entry alone and stop offering this card.
router.post(
  "/match/:matchId/dismiss",
  [check("matchId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const id = parseInt(req.params.matchId, 10);

    const match = await prisma.wishlistmatch.findUnique({
      where: { id },
      select: { id: true, wishlistid: true, resolved: true },
    });
    if (!match || match.resolved) {
      return res.status(404).json({ message: messages.MATCH_NOT_FOUND });
    }

    // The customer decided against it: remove the WISH itself (its matches
    // cascade), so the matcher does not simply raise it again next run.
    // Dismissing only this match would re-appear in ten minutes.
    await prisma.wishlist.delete({ where: { id: match.wishlistid } });
    return res.status(200).json({ message: messages.MATCH_DISMISSED });
  })
);

// --------------------------------------------------------------------------
// Prepare queue: pending customer orders (from a confirmed cart) whose copies
// are reserved but not yet physically pulled. One row per copy still to fetch,
// with where it sits, so the shop can separate them card by card. When the
// last copy of an order is pulled, the customer is told it is ready.
// --------------------------------------------------------------------------
router.get(
  "/prepare",
  asyncHandler(async (req, res) => {
    const prisma = req.prisma;
    await releaseExpiredOrders(prisma);

    const orders = await prisma.order.findMany({
      where: { status: "pending", playerid: { not: null } },
      include: {
        player: { select: { id: true, name: true } },
        orderline: {
          include: {
            card: { include: { cardgeneral: true } },
            // The copies claimed onto this line, with where each one sits.
            cardplacement: { include: LOCATION_INCLUDE },
          },
        },
      },
      orderBy: { created: "asc" },
    });

    const result = [];
    for (const order of orders) {
      const copies = [];
      for (const line of order.orderline) {
        for (const pl of line.cardplacement) {
          if (pl.pulled) continue; // already fetched into the bag
          copies.push({
            placementid: pl.id,
            lineid: line.id,
            cardid: line.cardid,
            name: line.card?.cardgeneral?.name ?? null,
            cardsetcode: line.card?.cardgeneral?.cardsetcode ?? null,
            image: line.card?.cardgeneral?.image ?? null,
            variant: line.card?.variant ?? null,
            kind: line.kind,
            origin: lineOrigin(line),
            price: line.price,
            location: describeLocation(pl),
          });
        }
      }
      if (copies.length) {
        result.push({
          orderid: order.id,
          playerid: order.playerid,
          name: order.player?.name ?? null,
          created: order.created,
          copies,
        });
      }
    }
    return res.status(200).json(result);
  })
);

// Mark one reserved copy as physically pulled into the bag.
router.post(
  "/prepare/:placementId/pull",
  [check("placementId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const placementId = parseInt(req.params.placementId, 10);

    const outcome = await prisma.$transaction(async (tx) => {
      const pl = await tx.cardplacement.findUnique({
        where: { id: placementId },
        include: {
          orderline: {
            include: {
              order: { select: { id: true, playerid: true, status: true } },
            },
          },
        },
      });
      const order = pl?.orderline?.order;
      if (!pl || !pl.orderlineid || !order || order.status !== "pending") {
        return { notFound: true };
      }
      if (!pl.pulled) {
        await tx.cardplacement.update({
          where: { id: placementId },
          data: { pulled: true },
        });
      }
      // An auto-buy line, once fully pulled, has answered its wish — remove it
      // so the matcher stops raising it (SET NULL keeps the order line).
      if (pl.orderline.wishlistid) {
        const unpulledInLine = await tx.cardplacement.count({
          where: { orderlineid: pl.orderlineid, pulled: false },
        });
        if (unpulledInLine === 0) {
          await tx.wishlist.deleteMany({
            where: { id: pl.orderline.wishlistid },
          });
        }
      }
      // Ready to pick up once nothing on the order is left unpulled. Told once,
      // at the last copy, so a three-card order is not announced three times.
      const remaining = await tx.cardplacement.count({
        where: { orderline: { is: { orderid: order.id } }, pulled: false },
      });
      if (remaining === 0 && order.playerid) {
        await tx.notification.create({
          data: {
            playerid: order.playerid,
            kind: "order_ready",
            orderid: order.id,
            created: nowSeconds(),
          },
        });
      }
      return { ready: remaining === 0 };
    });

    if (outcome.notFound) {
      return res.status(404).json({ message: messages.ORDER_NOT_FOUND });
    }
    return res.status(200).json({ message: messages.MATCH_SET_ASIDE, ready: outcome.ready });
  })
);

// Drop ONE copy from a customer's order instead of separating it — the shop's
// side of the "Quitar" the customer has on their own order (the card cannot
// be found, is damaged, …). Only a copy still waiting on the prepare queue:
// it never left its pocket, so unlinking it puts it straight back on sale.
// Its line shrinks by one (or goes), and an order left with no lines is
// cancelled. If what remains is all separated, the customer is told it is
// ready, exactly as when the last copy is pulled.
router.post(
  "/prepare/:placementId/drop",
  [check("placementId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const placementId = parseInt(req.params.placementId, 10);

    const outcome = await prisma.$transaction(async (tx) => {
      const pl = await tx.cardplacement.findUnique({
        where: { id: placementId },
        include: {
          orderline: {
            include: {
              order: {
                select: { id: true, playerid: true, status: true, paidat: true },
              },
            },
          },
        },
      });
      const line = pl?.orderline;
      const order = line?.order;
      if (!pl || !line || !order || order.status !== "pending") {
        return { notFound: true };
      }
      if (order.paidat != null) return { paid: true };
      // Separated copies are in the bag: Pedidos' "Quitar" handles those.
      if (pl.pulled) return { pulled: true };

      await tx.cardplacement.update({
        where: { id: placementId },
        data: { orderlineid: null, pulled: false },
      });
      if (line.quantity > 1) {
        await tx.orderline.update({
          where: { id: line.id },
          data: { quantity: line.quantity - 1 },
        });
      } else {
        await tx.orderline.delete({ where: { id: line.id } });
      }

      const lines = await tx.orderline.count({ where: { orderid: order.id } });
      if (lines === 0) {
        await tx.order.update({
          where: { id: order.id },
          data: { status: "cancelled", closed: nowSeconds() },
        });
        return { cancelled: true };
      }
      const unpulled = await tx.cardplacement.count({
        where: { orderline: { is: { orderid: order.id } }, pulled: false },
      });
      if (unpulled === 0 && order.playerid) {
        await tx.notification.create({
          data: {
            playerid: order.playerid,
            kind: "order_ready",
            orderid: order.id,
            created: nowSeconds(),
          },
        });
      }
      return { cancelled: false };
    });

    if (outcome.notFound) {
      return res.status(404).json({ message: messages.ORDER_NOT_FOUND });
    }
    if (outcome.paid) {
      return res.status(400).json({ message: messages.ORDER_ALREADY_PAID });
    }
    if (outcome.pulled) {
      return res.status(409).json({ message: messages.PREPARE_ALREADY_PULLED });
    }
    return res.status(200).json({
      message: outcome.cancelled ? messages.ORDER_CANCELLED : messages.LINE_REMOVED,
      ordercancelled: outcome.cancelled,
    });
  })
);

// How fresh the ingested data is, for the "Actualización de datos" card on the
// Precios page. Cheap to call: three run-log lookups per source and one count.
//
// Per source:
//   updated — the last run that actually ingested something (ok, not skipped):
//             when, how many rows it wrote, and the upstream date it carried
//             (CardKingdom's created_at, Scryfall's updated_at).
//   checked — when the source was last looked at successfully, skips included.
//             The CardKingdom sync does not log its "nothing new" checks, so
//             there it equals `updated`.
//   failed  — the latest run, if it failed AFTER the last success: a failure
//             that was since fixed by a good run is not news.
router.get(
  "/syncstatus",
  asyncHandler(async (req, res) => {
    const prisma = req.prisma;

    const sources = ["cardkingdom_prices", "default_cards", "wishlist_match"];
    const runs = await Promise.all(
      sources.map(async (source) => {
        const latest = (where) =>
          prisma.syncrun.findFirst({
            where: { source, ...where },
            orderBy: { started: "desc" },
          });
        const [updated, checked, last] = await Promise.all([
          latest({ ok: true, skipped: false }),
          latest({ ok: true }),
          latest({}),
        ]);
        return {
          source,
          updated: updated && {
            at: updated.finished ?? updated.started,
            rows: updated.cards,
            upstream: updated.bulkupdated,
          },
          checked: checked ? (checked.finished ?? checked.started) : null,
          failed:
            last && !last.ok ? { at: last.started, error: last.error } : null,
        };
      })
    );

    const [[{ priced }], totalPrintings] = await Promise.all([
      prisma.$queryRaw`
        SELECT count(DISTINCT scryfallid)::int AS priced
        FROM cardprice WHERE source = 'cardkingdom' AND retail IS NOT NULL`,
      prisma.cardgeneral.count(),
    ]);

    return res.status(200).json({
      runs,
      prices: { printingsPriced: priced, printingsTotal: totalPrintings },
    });
  })
);

// --------------------------------------------------------------------------
// Pricing policy
// --------------------------------------------------------------------------

// The pesos-per-dollar exchange rate, maintained by hand on the Precios page.
// Setting it only changes what is shown and what FUTURE bags snapshot; peso
// amounts already frozen on order lines keep the rate of their day.
//
// Body: { rate } — a positive number.
router.put(
  "/exchangerate",
  owner,
  asyncHandler(async (req, res) => {
    const rate = Number(req.body.rate);
    if (!Number.isFinite(rate) || rate <= 0) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    await setExchangeRate(req.prisma, rate);
    return res.status(200).json({ rate: await exchangeRate(req.prisma) });
  })
);

// The condition multipliers. CardKingdom quotes the NM price, so these are what
// turn it into a price for every other grade.
router.get(
  "/condition",
  owner,
  asyncHandler(async (req, res) => {
    const conditions = await req.prisma.cardcondition.findMany({
      orderBy: { id: "asc" },
    });
    return res.status(200).json(conditions);
  })
);

// Update the multipliers, then reprice everything they affect.
//
// Body: { conditions: [{ id, sellmultiplier, buymultiplier }] }
router.put(
  "/condition",
  owner,
  asyncHandler(async (req, res) => {
    const rows = req.body.conditions;
    if (!Array.isArray(rows) || !rows.length) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    // A multiplier above 1 would price a played card above near-mint, which is
    // always a slip rather than an intention.
    const valid = rows.every(
      (row) =>
        Number.isInteger(Number(row.id)) &&
        Number(row.sellmultiplier) >= 0 &&
        Number(row.sellmultiplier) <= 1 &&
        Number(row.buymultiplier) >= 0 &&
        Number(row.buymultiplier) <= 1
    );
    if (!valid) {
      return res.status(400).json({ message: messages.MULTIPLIER_RANGE });
    }

    const prisma = req.prisma;
    await prisma.$transaction(
      rows.map((row) =>
        prisma.cardcondition.update({
          where: { id: Number(row.id) },
          data: {
            sellmultiplier: Number(row.sellmultiplier),
            buymultiplier: Number(row.buymultiplier),
          },
        })
      )
    );

    // Changing policy is pointless if stock keeps yesterday's numbers, so this
    // reprices immediately rather than waiting for the nightly import.
    const applied = await applyReferencePrices(prisma);

    return res.status(200).json({ message: messages.MULTIPLIERS_SAVED, applied });
  })
);

// Set one card's prices by hand, and decide whether the import may move them.
//
// Body: { price, buyprice, pricelocked, buypricelocked }
// Each field is optional; omitting one leaves it untouched.
router.put(
  "/card/:cardId/price",
  [owner, check("cardId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const id = parseInt(req.params.cardId, 10);

    const card = await prisma.card.findUnique({ where: { id } });
    if (!card) {
      return res.status(404).json({ message: messages.CARD_NOT_FOUND });
    }

    const now = nowSeconds();
    const data = {};

    // A price may be cleared deliberately by sending null, which is different
    // from omitting the field.
    if (req.body.price !== undefined) {
      if (req.body.price !== null && !(Number(req.body.price) >= 0)) {
        return res.status(400).json({ message: messages.PARAMETERS_ERROR });
      }
      data.price = req.body.price === null ? null : Number(req.body.price);
      // A hand-set price IS the real price; a stale floor base must not keep
      // deciding the consignor's share.
      data.baseprice = null;
      data.priceupdate = now;
    }
    if (req.body.buyprice !== undefined) {
      if (req.body.buyprice !== null && !(Number(req.body.buyprice) >= 0)) {
        return res.status(400).json({ message: messages.PARAMETERS_ERROR });
      }
      data.buyprice = req.body.buyprice === null ? null : Number(req.body.buyprice);
      data.buypriceupdate = now;
    }
    if (typeof req.body.pricelocked === "boolean") {
      data.pricelocked = req.body.pricelocked;
    }
    if (typeof req.body.buypricelocked === "boolean") {
      data.buypricelocked = req.body.buypricelocked;
    }
    if (!Object.keys(data).length) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }

    const updated = await prisma.card.update({ where: { id }, data });

    // Unlocking is a request to rejoin the market, so put the reference price
    // back straight away rather than leaving a stale manual number until the
    // nightly run.
    const unlocked =
      (req.body.pricelocked === false && req.body.price === undefined) ||
      (req.body.buypricelocked === false && req.body.buyprice === undefined);
    if (unlocked) {
      await applyReferencePrices(prisma, { onlyCardIds: [id] });
    }

    const fresh = await prisma.card.findUnique({
      where: { id },
      select: {
        id: true,
        price: true,
        buyprice: true,
        pricelocked: true,
        buypricelocked: true,
      },
    });
    void updated;
    return res.status(200).json(fresh);
  })
);

const PIN_PRINTING_SELECT = {
  name: true,
  image: true,
  cardsetcode: true,
  cardsetname: true,
  collectornumber: true,
};

// Every fixed price. Mostly printing-level pins (the `fixedprice` table),
// which exist whether or not the version is in stock; any stock row that is
// locked WITHOUT a pin behind it (set before pins existed, or by hand in the
// database) is appended so it stays visible and resettable rather than
// becoming a lock nobody can find.
router.get(
  "/prices/fixed",
  [owner],
  asyncHandler(async (req, res) => {
    const prisma = req.prisma;

    const pins = await prisma.fixedprice.findMany({
      include: { cardgeneral: { select: PIN_PRINTING_SELECT } },
      orderBy: [{ updated: "desc" }],
    });

    // How many stock rows currently carry each pin (same printing AND
    // finish), so the page can say "sin stock" on a pin that is waiting for
    // copies to arrive.
    const keyOf = (scryfallid, finish) => `${scryfallid}:${finish}`;
    const counts = await prisma.card.groupBy({
      by: ["scryfallid", "variant"],
      where: {
        scryfallid: { in: pins.map((p) => p.scryfallid) },
        collection: { active: true },
      },
      _count: { _all: true },
    });
    const inStock = new Map(
      counts.map((c) => [keyOf(c.scryfallid, c.variant), c._count._all])
    );
    const pinned = new Set(pins.map((p) => keyOf(p.scryfallid, p.finish)));

    const lockedRows = await prisma.card.findMany({
      where: {
        collection: { active: true },
        OR: [{ pricelocked: true }, { buypricelocked: true }],
      },
      include: {
        cardgeneral: { select: PIN_PRINTING_SELECT },
        cardcondition: { select: { name: true } },
        cardlanguage: { select: { name: true } },
      },
      orderBy: [{ id: "asc" }],
    });
    // A locked row whose printing+finish has a pin is that pin's doing.
    const legacy = lockedRows.filter(
      (card) => !pinned.has(keyOf(card.scryfallid, card.variant))
    );

    return res.status(200).json([
      ...pins.map((pin) => ({
        kind: "version",
        scryfallid: pin.scryfallid,
        variant: pin.finish,
        name: pin.cardgeneral?.name ?? null,
        image: pin.cardgeneral?.image ?? null,
        cardsetcode: pin.cardgeneral?.cardsetcode ?? null,
        cardsetname: pin.cardgeneral?.cardsetname ?? null,
        collectornumber: pin.cardgeneral?.collectornumber ?? null,
        price: pin.price,
        buyprice: pin.buyprice,
        pricelocked: pin.price !== null,
        buypricelocked: pin.buyprice !== null,
        revert: pin.revert,
        instock: inStock.get(keyOf(pin.scryfallid, pin.finish)) ?? 0,
      })),
      ...legacy.map((card) => ({
        kind: "row",
        id: card.id,
        scryfallid: card.scryfallid,
        name: card.cardgeneral?.name ?? null,
        image: card.cardgeneral?.image ?? null,
        cardsetcode: card.cardgeneral?.cardsetcode ?? null,
        cardsetname: card.cardgeneral?.cardsetname ?? null,
        collectornumber: card.cardgeneral?.collectornumber ?? null,
        variant: card.variant,
        condition: card.cardcondition?.name ?? null,
        language: card.cardlanguage?.name ?? null,
        price: card.price,
        buyprice: card.buyprice,
        pricelocked: card.pricelocked,
        buypricelocked: card.buypricelocked,
      })),
    ]);
  })
);

// Fix a price by PRINTING and FINISH, in stock or not. Body:
// { scryfallid, finish (default nonfoil), price, buyprice, revert }.
//
// The pin is stored on the printing (`fixedprice`) and stamped onto whatever
// stock exists right now; stock that arrives later is stamped at creation
// (applyFixedPrice) and re-stamped by every price import, so fixing a price
// on an empty shelf means "when it shows up, it costs this". Sell and buy are
// independent — a side left out keeps following the market, and repeating the
// call with the other side fills the pin in rather than replacing it.
router.put(
  "/prices/fixed",
  [owner, check("scryfallid").trim().notEmpty()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const scryfallid = String(req.body.scryfallid).trim();

    const printing = await prisma.cardgeneral.findUnique({
      where: { scryfallid },
      select: { scryfallid: true, finishes: true, rarity: true },
    });
    if (!printing) {
      return res.status(404).json({ message: messages.CARD_NOT_FOUND });
    }
    // Each finish of a printing is its own pin. Omitted = nonfoil, so older
    // clients keep working; a finish the printing was never made in is refused.
    const finish = String(req.body.finish ?? DEFAULT_FINISH).trim();
    if (!finishesFor(printing).includes(finish)) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }

    const now = nowSeconds();
    // A SOFT pin (revert) is a stand-in used only until CardKingdom has a
    // reference; it leaves rows unlocked so the sync can take over. A hard pin
    // (default) is authoritative and locks its rows.
    const revert = req.body.revert === true;
    const pinData = { revert };
    if (req.body.price !== undefined && req.body.price !== null) {
      if (!(Number(req.body.price) >= 0)) {
        return res.status(400).json({ message: messages.PARAMETERS_ERROR });
      }
      pinData.price = Number(req.body.price);
    }
    if (req.body.buyprice !== undefined && req.body.buyprice !== null) {
      if (!(Number(req.body.buyprice) >= 0)) {
        return res.status(400).json({ message: messages.PARAMETERS_ERROR });
      }
      pinData.buyprice = Number(req.body.buyprice);
    }
    if (pinData.price === undefined && pinData.buyprice === undefined) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }

    await prisma.fixedprice.upsert({
      where: { scryfallid_finish: { scryfallid, finish } },
      create: { scryfallid, finish, ...pinData, updated: now },
      update: { ...pinData, updated: now },
    });

    let count = 0;
    if (pinData.price !== undefined) {
      // The pin obeys the $1 floor: a rare/mythic set below $1 sells at $1 with
      // the pin kept as the commission base (baseprice).
      const { price, baseprice } = pinnedSell(pinData.price, printing.rarity ?? null);
      if (revert) {
        // Fill only the rows CardKingdom has not priced (price null), and
        // leave them unlocked so a future reference wins.
        const r = await prisma.card.updateMany({
          where: {
            scryfallid,
            variant: finish,
            collection: { active: true },
            pricelocked: false,
            price: null,
          },
          data: { price, baseprice, priceupdate: now },
        });
        count += r.count;
      } else {
        const r = await prisma.card.updateMany({
          where: { scryfallid, variant: finish, collection: { active: true } },
          data: {
            price,
            baseprice,
            pricelocked: true,
            priceupdate: now,
          },
        });
        count += r.count;
      }
    }
    if (pinData.buyprice !== undefined) {
      const r = await prisma.card.updateMany({
        where: { scryfallid, variant: finish, collection: { active: true } },
        data: {
          buyprice: pinData.buyprice,
          buypricelocked: true,
          buypriceupdate: now,
        },
      });
      count += r.count;
    }

    return res.status(200).json({ updated: count });
  })
);

// Unpin a printing: the version rejoins the market. The pin goes, its stock
// rows unlock, and the reference price is put back straight away rather than
// leaving a stale manual number until the nightly run.
router.delete(
  "/prices/fixed/:scryfallid/:finish?",
  [owner, check("scryfallid").trim().notEmpty()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const scryfallid = String(req.params.scryfallid).trim();
    const finish = String(req.params.finish ?? DEFAULT_FINISH).trim();
    const where = { scryfallid_finish: { scryfallid, finish } };

    const pin = await prisma.fixedprice.findUnique({ where });
    if (!pin) {
      return res.status(404).json({ message: messages.CARD_NOT_FOUND });
    }
    // The pin goes first: applyReferencePrices re-stamps any pin it can still
    // see, so deleting after unlocking would race it back on.
    await prisma.fixedprice.delete({ where });

    // Only this finish's rows: the other finish may have a pin of its own.
    const rows = await prisma.card.findMany({
      where: { scryfallid, variant: finish },
      select: { id: true },
    });
    if (rows.length) {
      await prisma.card.updateMany({
        where: { scryfallid, variant: finish },
        data: { pricelocked: false, buypricelocked: false },
      });
      await applyReferencePrices(prisma, {
        onlyCardIds: rows.map((r) => r.id),
      });
    }

    return res.status(200).json({ message: messages.PIN_REMOVED });
  })
);

// --------------------------------------------------------------------------
// User roles
// --------------------------------------------------------------------------

const ROLES = ["customer", "staff", "owner"];

// Everyone with an account, with their phone and — for customers — their store
// credit. The Usuarios page splits them into admins and clients.
router.get(
  "/player",
  owner,
  asyncHandler(async (req, res) => {
    const prisma = req.prisma;
    const players = await prisma.player.findMany({
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        collection: { select: { id: true } },
      },
      orderBy: [{ role: "asc" }, { name: "asc" }],
    });

    // Credit only applies to customers, and it is the same split as
    // creditBalances (sale money vs store credit) — but computed for every
    // customer at once in two grouped reads rather than a query per person.
    const customerCollectionIds = players
      .filter((p) => p.role === "customer")
      .flatMap((p) => p.collection.map((c) => c.id));

    const saleMoneyByCollection = new Map();
    const storeCreditByCollection = new Map();
    if (customerCollectionIds.length) {
      const [sales, adjustments] = await Promise.all([
        prisma.sale.findMany({
          where: { collectionid: { in: customerCollectionIds } },
          select: {
            collectionid: true,
            price: true,
            baseprice: true,
            percent: true,
            quantity: true,
            paidamount: true,
          },
        }),
        prisma.creditadjustment.findMany({
          where: { collectionid: { in: customerCollectionIds } },
          select: { collectionid: true, amount: true },
        }),
      ]);
      for (const s of sales) {
        const cur = saleMoneyByCollection.get(s.collectionid) ?? CREDIT_ZERO;
        saleMoneyByCollection.set(s.collectionid, cur.add(saleRemaining(s)));
      }
      for (const a of adjustments) {
        const cur = storeCreditByCollection.get(a.collectionid) ?? CREDIT_ZERO;
        storeCreditByCollection.set(a.collectionid, cur.add(a.amount));
      }
    }

    // Sale money is clamped at zero; store credit may be negative (the
    // customer owes the shop), so it is shown as-is.
    const sumOf = (byCollection, collections, clamp) => {
      let total = CREDIT_ZERO;
      for (const c of collections) {
        total = total.add(byCollection.get(c.id) ?? CREDIT_ZERO);
      }
      return (clamp && total.isNegative() ? CREDIT_ZERO : total).toString();
    };

    return res.status(200).json(
      players.map((p) => {
        const isCustomer = p.role === "customer";
        return {
          id: p.id,
          name: p.name,
          email: p.email,
          phone: p.phone,
          role: p.role,
          saleMoney: isCustomer ? sumOf(saleMoneyByCollection, p.collection, true) : null,
          storeCredit: isCustomer ? sumOf(storeCreditByCollection, p.collection, false) : null,
        };
      })
    );
  })
);

// Edit an account: its name and phone. Email is the login identifier and is
// not editable here; roles have their own route.
router.put(
  "/player/:playerId",
  [owner, check("playerId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const id = parseInt(req.params.playerId, 10);

    const data = {};
    if (typeof req.body.name === "string" && req.body.name.trim()) {
      data.name = req.body.name.trim();
    }
    // Phone is free-form and optional: an empty string clears it.
    if (req.body.phone !== undefined) {
      const phone = String(req.body.phone).trim();
      data.phone = phone === "" ? null : phone;
    }
    if (!Object.keys(data).length) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }

    try {
      const updated = await prisma.player.update({
        where: { id },
        data,
        select: { id: true, name: true, email: true, phone: true, role: true },
      });
      return res.status(200).json(updated);
    } catch (e) {
      if (e?.code === "P2025") {
        return res.status(404).json({ message: messages.USER_NOT_FOUND });
      }
      throw e;
    }
  })
);

// Adjust a customer's store credit by a signed amount, entered in PESOS and
// stored in dollars at today's rate. A positive amount grants credit, a
// negative one removes it — and may take the balance below zero, which is
// kept and shown as a negative store credit.
router.post(
  "/player/:playerId/credit",
  [owner, check("playerId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const id = parseInt(req.params.playerId, 10);

    const pesos = Number(req.body.pesos);
    if (!Number.isFinite(pesos) || pesos === 0) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const note =
      typeof req.body.note === "string" && req.body.note.trim()
        ? req.body.note.trim().slice(0, 200)
        : null;

    const target = await prisma.player.findUnique({
      where: { id },
      select: { role: true, collection: { select: { id: true }, orderBy: { id: "asc" } } },
    });
    if (!target) {
      return res.status(404).json({ message: messages.USER_NOT_FOUND });
    }
    // Admins are the shop; they have no consignment credit to adjust.
    if (target.role !== "customer" || !target.collection.length) {
      return res.status(400).json({ message: messages.CREDIT_NOT_CUSTOMER });
    }

    // Pesos → dollars at the shop's rate; the credit ledger is in dollars.
    const rate = await exchangeRate(prisma);
    if (!rate) {
      return res.status(400).json({ message: messages.CREDIT_NO_RATE });
    }
    const dollars = Number((pesos / rate).toFixed(2));
    if (dollars === 0) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }

    await prisma.creditadjustment.create({
      data: {
        collectionid: target.collection[0].id,
        amount: dollars,
        date: nowSeconds(),
        note,
      },
    });

    return res.status(200).json({ message: messages.CREDIT_ADJUSTED });
  })
);

// Pay a consignor part (or all) of the SALE MONEY the store owes them — the
// "dinero en la tienda" the Usuarios list shows. The amount comes in pesos
// (what actually changes hands); it is converted to dollars, capped at what is
// owed (never pay more than the debt), and settled oldest sale first. The debt
// drops by exactly that, and a payout row lands in the history.
router.post(
  "/player/:playerId/pay",
  [owner, check("playerId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const id = parseInt(req.params.playerId, 10);

    const pesos = Number(req.body.pesos);
    if (!Number.isFinite(pesos) || pesos <= 0) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }

    const target = await prisma.player.findUnique({
      where: { id },
      select: { role: true, collection: { select: { id: true } } },
    });
    if (!target) {
      return res.status(404).json({ message: messages.USER_NOT_FOUND });
    }
    // Only a customer is a consignor the store owes; the shop's own accounts
    // sell the store's own stock.
    if (target.role !== "customer" || !target.collection.length) {
      return res.status(400).json({ message: messages.CREDIT_NOT_CUSTOMER });
    }

    // Pesos → dollars at the shop's rate; the money ledger is in dollars.
    const rate = await exchangeRate(prisma);
    if (!rate) {
      return res.status(400).json({ message: messages.CREDIT_NO_RATE });
    }
    const collectionIds = target.collection.map((c) => c.id);

    const paid = await prisma.$transaction(async (tx) => {
      const owed = await saleMoneyOwed(tx, collectionIds);
      if (owed.lte(0)) return null; // nothing to pay
      let pay = new Prisma.Decimal(pesos / rate).toDecimalPlaces(2);
      // Never more than the debt; and snap to the full balance when within a
      // cent, so "pay everything" leaves nothing stranded by peso rounding.
      if (pay.gt(owed) || owed.sub(pay).lt(0.01)) pay = owed;
      return payConsignor(tx, collectionIds, pay, nowSeconds());
    });

    if (paid === null) {
      return res.status(400).json({ message: messages.NOTHING_OWED });
    }
    return res.status(200).json({
      message: messages.PAYMENT_DONE,
      paid: paid.toFixed(2),
      paidpesos: Math.round(Number(paid) * rate),
    });
  })
);

// One account's activity, newest first: purchases (completed orders), sales
// (their consigned cards that sold), and store-credit changes (grants,
// deductions, and credit spent at the counter). All amounts are dollars; the
// UI shows pesos.
router.get(
  "/player/:playerId/history",
  [owner, check("playerId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const id = parseInt(req.params.playerId, 10);

    const history = await buildPlayerHistory(prisma, id);
    if (!history) {
      return res.status(404).json({ message: messages.USER_NOT_FOUND });
    }
    return res.status(200).json(history);
  })
);

// Change someone's role.
//
// There is no "create staff account" here on purpose: people register
// themselves as customers and the owner promotes them, so there is never a
// password set by one person on behalf of another.
router.put(
  "/player/:playerId/role",
  [owner, check("playerId").isNumeric(), check("role").isIn(ROLES)],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const id = parseInt(req.params.playerId, 10);
    const role = req.body.role;

    // An owner demoting themselves would lock the door from the inside, and
    // it is never what was meant.
    if (id === req.playerId) {
      return res.status(400).json({ message: messages.ROLE_SELF });
    }

    const target = await prisma.player.findUnique({ where: { id } });
    if (!target) {
      return res.status(404).json({ message: messages.USER_NOT_FOUND });
    }

    // The shop must keep at least one owner, or nobody can grant the role back.
    if (target.role === "owner" && role !== "owner") {
      const owners = await prisma.player.count({ where: { role: "owner" } });
      if (owners <= 1) {
        return res.status(400).json({ message: messages.ROLE_LAST_OWNER });
      }
    }

    const updated = await prisma.player.update({
      where: { id },
      data: { role },
      select: { id: true, name: true, email: true, role: true },
    });

    // A staff or owner member needs a collection to file shop stock into:
    // shop-owned containers file into the acting member's own collection. Every
    // self-registered account already has one, but an account created outside
    // the registration flow (seeded, or hand-inserted) never got one — which is
    // what made the first shop add/import fail with an unexplained error.
    // Guarantee one exists at promotion so it cannot happen again.
    if (role === "staff" || role === "owner") {
      const hasCollection = await prisma.collection.findFirst({
        where: { playerid: id },
        select: { id: true },
      });
      if (!hasCollection) {
        // percent 1.0 = the shop keeps 100%: a staff/owner collection holds the
        // shop's OWN stock, so a sale from it owes nobody. Change it per account
        // if that member also consigns their own cards for a cut.
        await prisma.collection.create({
          data: { playerid: id, percent: 1.0, active: true },
        });
      }
    }

    return res.status(200).json(updated);
  })
);

// --------------------------------------------------------------------------
// Stock search, for the counter
// --------------------------------------------------------------------------

// Find stock by card name, with everything the shop needs to price or sell it.
//
// This used to be `/store/search/:name`, which the storefront also served —
// meaning an unauthenticated shopper could read the consignor's name, the
// commission percentage and the CardKingdom buylist price for every card in the
// shop. The public route now returns a narrow shape and this one, behind the
// staff gate, carries the commercially sensitive fields.
router.get(
  "/cards/search",
  [check("q").trim().notEmpty()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const q = String(req.query.q).trim();

    await releaseExpiredOrders(prisma);

    const cards = await prisma.card.findMany({
      where: {
        collection: { active: true },
        cardgeneral: { name: { contains: q, mode: "insensitive" } },
      },
      include: {
        cardgeneral: {
          include: { cardprice: { where: { source: "cardkingdom" } } },
        },
        cardcondition: { select: { name: true } },
        cardlanguage: { select: { name: true } },
        collection: {
          select: { id: true, percent: true, player: { select: { name: true } } },
        },
      },
      take: 200,
    });

    const { reserved, offSale } = await availabilityFor(prisma, cards);

    const flattened = cards
      .map((card) => {
        const { cardgeneral: g, cardcondition, cardlanguage, collection } = card;
        // The CardKingdom quote for THIS printing and finish, so the shop can
        // price against a reference rather than from memory.
        const reference = (g?.cardprice ?? []).find(
          (row) => row.finish === (card.variant || "nonfoil")
        );
        return {
          id: card.id,
          scryfallid: card.scryfallid,
          cardname: g?.name ?? null,
          image: g?.image ?? null,
          cardsetcode: g?.cardsetcode ?? null,
          cardsetname: g?.cardsetname ?? null,
          typeline: g?.typeline ?? null,
          variant: card.variant,
          condition: cardcondition?.name ?? null,
          language: cardlanguage?.name ?? null,
          quantity: card.quantity,
          reserved: reserved.get(card.id) ?? 0,
          offsale: offSale.get(card.id) ?? 0,
          available: availableOf(card, reserved, offSale),
          price: card.price,
          buyprice: card.buyprice,
          pricelocked: card.pricelocked,
          buypricelocked: card.buypricelocked,
          ckretail: reference?.retail ?? null,
          ckbuylist: reference?.buylist ?? null,
          ckpricedate: reference?.pricedate ?? null,
          collection: collection?.id ?? null,
          player: collection?.player?.name ?? null,
          percent: collection?.percent ?? null,
        };
      })
      .sort((a, b) => (a.cardname ?? "").localeCompare(b.cardname ?? ""));

    if (!flattened.length) {
      return res.status(404).json({ message: messages.CARD_NOT_FOUND });
    }

    return res.status(200).json({
      numberOfCards: flattened.length,
      cards: flattened,
    });
  })
);

// In-stock cards that have no price yet — the home page lists these so the shop
// can price them before they can be sold. Commons and uncommons are excluded:
// they get an automatic default (35c / 50c) from the pricing pipeline, so a
// null price on those is transient, not a card waiting on a human. Everything
// listed is a rare/mythic/special with no CardKingdom reference and no fixed
// price. Only cards with a copy physically in a for-sale container (not in a
// pick-up bag).
//
// ONE ROW PER CARD (printing + finish), not per stock row: the same card
// loaded in several languages or conditions (or by several consignors) is
// priced once — `cardids` lists every unpriced stock row it stands for and
// `instock` sums their copies. POST /admin/unpriced/:cardId/price prices them
// all. Foil and non-foil stay apart: they are different prices.
router.get(
  "/unpriced",
  asyncHandler(async (req, res) => {
    const prisma = req.prisma;
    const cards = await prisma.card.findMany({
      where: {
        price: null,
        approved: true,
        collection: { active: true },
        cardgeneral: { rarity: { notIn: ["common", "uncommon"] } },
        cardplacement: {
          some: { orderlineid: null, storage: { state: "for_sale" } },
        },
      },
      include: {
        cardgeneral: true,
        _count: {
          select: {
            cardplacement: {
              where: { orderlineid: null, storage: { state: "for_sale" } },
            },
          },
        },
      },
    });

    const byCard = new Map();
    for (const card of cards) {
      const key = `${card.scryfallid}|${card.variant}`;
      const row = byCard.get(key);
      if (row) {
        row.cardids.push(card.id);
        row.instock += card._count.cardplacement;
        continue;
      }
      byCard.set(key, {
        cardid: card.id,
        cardids: [card.id],
        scryfallid: card.scryfallid,
        name: card.cardgeneral?.name ?? null,
        cardsetcode: card.cardgeneral?.cardsetcode ?? null,
        cardsetname: card.cardgeneral?.cardsetname ?? null,
        image: card.cardgeneral?.image ?? null,
        rarity: card.cardgeneral?.rarity ?? null,
        variant: card.variant,
        instock: card._count.cardplacement,
      });
    }

    return res.status(200).json(
      [...byCard.values()].sort((a, b) =>
        (a.name ?? "").localeCompare(b.name ?? "")
      )
    );
  })
);

// Price a card from the "sin precio" list ONCE for every version of it in the
// shop: every stock row of the same printing and finish (any language, any
// condition, any consignor) that has no price yet. The price entered is the
// NM price; each copy gets it times its condition's sell multiplier (Precios
// page), on a 5-cent step, with the $1 floor on rares/mythics — the same
// rules a CardKingdom reference goes through (services/pricing.js
// gradedSell). Rows that already have a price are left alone.
//
// Body: { price (NM), pricelocked } — pricelocked as in PUT /card/:id/price.
// Returns { updated } — how many stock rows were priced.
router.post(
  "/unpriced/:cardId/price",
  [owner, check("cardId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const price = Number(req.body?.price);
    if (req.body?.price == null || !(price >= 0)) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const prisma = req.prisma;
    const card = await prisma.card.findUnique({
      where: { id: parseInt(req.params.cardId, 10) },
      select: {
        scryfallid: true,
        variant: true,
        cardgeneral: { select: { rarity: true } },
      },
    });
    if (!card || !card.scryfallid) {
      return res.status(404).json({ message: messages.CARD_NOT_FOUND });
    }
    const rarity = card.cardgeneral?.rarity ?? null;

    const [copies, conditions] = await Promise.all([
      prisma.card.findMany({
        where: {
          scryfallid: card.scryfallid,
          variant: card.variant,
          price: null,
          collection: { active: true },
        },
        select: { id: true, conditionid: true },
      }),
      prisma.cardcondition.findMany({
        select: { id: true, sellmultiplier: true },
      }),
    ]);
    const multiplierFor = new Map(
      conditions.map((c) => [c.id, c.sellmultiplier])
    );

    const now = nowSeconds();
    const pricelocked = req.body?.pricelocked !== false;
    await prisma.$transaction(
      copies.map((copy) => {
        const next = gradedSell(price, multiplierFor.get(copy.conditionid), rarity);
        return prisma.card.update({
          where: { id: copy.id },
          data: {
            price: next.price,
            baseprice: next.baseprice,
            priceupdate: now,
            pricelocked,
          },
        });
      })
    );
    return res.status(200).json({ updated: copies.length });
  })
);

export default router;
