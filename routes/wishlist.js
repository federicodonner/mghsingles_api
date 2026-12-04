// Route file for a customer's wishlist.
//
// Mounted at /wishlist behind `authentication` (see app.js).
//
// An entry is a card NAME plus four independent constraints — version
// (printing), language, grade (condition) and finish (variant). Each constraint
// is an EXPLICIT list of what is accepted, and never empty: a new entry starts
// with every option listed, and the customer unticks what they do not want
// (see services/wishlistOptions.js for why "empty means any" was dropped).
//
// Finish names are Scryfall's: nonfoil, foil, etched.
//
// Entries never expire.
import { Router } from "express";
var router = Router();
import { check, validationResult } from "express-validator";
import messages from "../data/messages.js";
import { quotePrintings } from "../services/pricing.js";
import { parseDeckList, nameVariants } from "../services/deckList.js";
import asyncHandler, { requirePlayerId } from "../middleware/asyncHandler.js";

// Normalise a constraint list from the request: unique, right type, capped,
// and an empty list always meaning "any". The cap matters because these lists
// are PERSISTED and re-scanned on every wishlist read and matcher run — an
// unbounded array would be stored amplification. No real card has anywhere
// near this many printings/languages/finishes.
// Basic lands have ~900 printings, and an entry now lists every printing it
// accepts, so the cap sits above that.
const MAX_CONSTRAINTS = 2000;
function readList(value, cast) {
  if (!Array.isArray(value)) return [];
  const cleaned = value
    .slice(0, MAX_CONSTRAINTS)
    .map(cast)
    .filter((v) => (typeof v === "number" ? Number.isInteger(v) : Boolean(v)));
  return [...new Set(cleaned)];
}
const readIds = (v) => readList(v, (x) => parseInt(x, 10));
const readStrings = (v) => readList(v, (x) => String(x).trim());

import { DEFAULT_FINISH } from "../services/finishes.js";
import { releaseExpiredOrders } from "../services/orders.js";
import { availabilityFor, availableOf } from "../services/availability.js";
import { raisePinnedMatch, setAsideMatch, MatchError } from "../services/matches.js";
import {
  allOptions,
  sharedOptions,
  fillEmpty,
  onlyValid,
} from "../services/wishlistOptions.js";

// Does this card satisfy the entry? Each category is checked independently.
// Entries no longer store empty lists, but an empty one is still read as a
// wildcard so a legacy row can never silently match nothing.
function matches(entry, card) {
  if (entry.versions.length && !entry.versions.includes(card.scryfallid)) {
    return false;
  }
  if (entry.languageids.length && !entry.languageids.includes(card.languageid)) {
    return false;
  }
  if (
    entry.conditionids.length &&
    !entry.conditionids.includes(card.conditionid)
  ) {
    return false;
  }
  // `variant` is required now, but a legacy row could still be empty; treat
  // that as an ordinary card rather than as matching nothing.
  if (
    entry.variants.length &&
    !entry.variants.includes(card.variant || DEFAULT_FINISH)
  ) {
    return false;
  }
  return true;
}

// Decorate entries with the finishes their card actually exists in.
//
// This used to also compute what was in stock for each entry, which the
// wishlist no longer shows: a wishlist is a statement of what you want, not a
// storefront, and mixing "here is what we have" into it made the two jobs one
// screen. Dropping it also removed a card scan, two groupBy queries and an
// expiry sweep from every load of this page.
//
// `availableFinishes` stays because the editor needs it — without it the finish
// filter would offer "foil" for a card that has never been printed in foil.
async function attachFinishes(prisma, entries) {
  if (!entries.length) return [];

  const printings = await prisma.cardgeneral.findMany({
    where: { name: { in: entries.map((e) => e.name), mode: "insensitive" } },
    select: { name: true, finishes: true },
  });

  const finishesByName = new Map();
  // How many printings each card has, so a collapsed row can say "all" or
  // "3 of 69" without loading the version grid.
  const versionCountByName = new Map();
  for (const printing of printings) {
    const key = printing.name.toLowerCase();
    versionCountByName.set(key, (versionCountByName.get(key) ?? 0) + 1);
    if (!finishesByName.has(key)) finishesByName.set(key, new Set());
    const set = finishesByName.get(key);
    for (const finish of printing.finishes.length
      ? printing.finishes
      : [DEFAULT_FINISH]) {
      set.add(finish);
    }
  }

  return entries.map((entry) => ({
    id: entry.id,
    name: entry.name,
    created: entry.created,
    quantity: entry.quantity,
    autobuy: entry.autobuy,
    versions: entry.versions,
    languageids: entry.languageids,
    conditionids: entry.conditionids,
    variants: entry.variants,
    availableFinishes: [
      ...(finishesByName.get(entry.name.toLowerCase()) ?? []),
    ],
    versionCount: versionCountByName.get(entry.name.toLowerCase()) ?? 0,
  }));
}

// The customer's wishlist, each entry saying what satisfies it right now.
router.get(
  "/",
  asyncHandler(async (req, res) => {
    const playerId = requirePlayerId(req);
    const prisma = req.prisma;

    const entries = await prisma.wishlist.findMany({
      where: { playerid: playerId },
      orderBy: { name: "asc" },
    });

    return res.status(200).json(await attachFinishes(prisma, entries));
  })
);

// Which of these stock rows are already covered by this customer's wishlist.
//
//   /wishlist/covers?cardids=12,13,14  ->  { "12": true, "13": false, ... }
//
// The storefront asks this to decide whether a tile's button offers to add the
// card or reports that it is already wanted. It has to be per STOCK ROW, not
// per name: an entry pinned to the Tenth Edition printing does not cover the
// Secret Lair one, and a button saying "already on your list" over a version
// the wishlist will never match is a lie.
//
// It runs the same `matches` the scheduled matcher uses, rather than the
// storefront reimplementing that logic — two copies of a matching rule is two
// rules, and the one the customer sees would drift from the one that actually
// sets cards aside.
router.get(
  "/covers",
  asyncHandler(async (req, res) => {
    const playerId = requirePlayerId(req);
    const prisma = req.prisma;

    const ids = String(req.query.cardids ?? "")
      .split(",")
      .map((n) => parseInt(n, 10))
      .filter((n) => n > 0)
      .slice(0, 200);
    if (!ids.length) return res.status(200).json({});

    const [entries, cards] = await Promise.all([
      prisma.wishlist.findMany({ where: { playerid: playerId } }),
      prisma.card.findMany({
        where: { id: { in: ids } },
        include: { cardgeneral: { select: { name: true } } },
      }),
    ]);

    const byName = new Map();
    for (const entry of entries) byName.set(entry.name.toLowerCase(), entry);

    const covered = {};
    for (const card of cards) {
      const entry = byName.get((card.cardgeneral?.name ?? "").toLowerCase());
      covered[card.id] = Boolean(entry && matches(entry, card));
    }

    return res.status(200).json(covered);
  })
);

// Every printing of a wishlisted card, for the version picker.
//
// Exact name match, unlike /card/versions/:cardName which is a substring
// search meant for the store's search box.
router.get(
  "/:wishlistId/versions",
  [check("wishlistId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const playerId = requirePlayerId(req);
    const prisma = req.prisma;
    const id = parseInt(req.params.wishlistId, 10);

    const entry = await prisma.wishlist.findFirst({
      where: { id, playerid: playerId },
    });
    if (!entry) {
      return res.status(404).json({ message: messages.WISHLIST_NOT_FOUND });
    }

    const versions = await prisma.cardgeneral.findMany({
      where: { name: { equals: entry.name, mode: "insensitive" } },
      select: {
        scryfallid: true,
        cardsetcode: true,
        cardsetname: true,
        collectornumber: true,
        image: true,
        releasedatyear: true,
        // Which finishes THIS printing exists in, so the picker can say so.
        finishes: true,
        rarity: true,
      },
      orderBy: [{ releasedatyear: "asc" }, { cardsetcode: "asc" }],
    });

    // What each printing would cost at this shop — the full selling rules
    // (pins, NM reference, defaults, the $1 floor on cheap rares), so the
    // picker quotes the same number a copy will carry when it arrives.
    const quotes = await quotePrintings(prisma, versions);

    return res.status(200).json(
      versions.map(({ rarity, ...version }) => ({
        ...version,
        price: quotes.get(version.scryfallid) ?? null,
      }))
    );
  })
);

// How many copies an entry may ask for. 4 is the deck limit; wanting more of a
// single card is a conversation with the shop, not a wishlist row.
const MIN_WANTED = 1;
const MAX_WANTED = 4;

function readQuantity(value, fallback = MIN_WANTED) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_WANTED, Math.max(MIN_WANTED, n));
}

// Merge two constraint lists. Both are explicit now (incoming lists are filled
// before merging); an empty one is only a legacy "any", which stays as broad
// as it was.
function union(current, incoming) {
  if (!current.length || !incoming.length) return [];
  const seen = new Set(current);
  return [...current, ...incoming.filter((v) => !seen.has(v))];
}

// The catalogue's spelling of an imported name, or null. Exact first
// (case-insensitive), then the export-format variants (split cards written
// "A/B"), then a double-faced card named by its front face only.
async function catalogueName(prisma, name) {
  for (const variant of nameVariants(name)) {
    const known = await prisma.cardgeneral.findFirst({
      where: { name: { equals: variant, mode: "insensitive" } },
      select: { name: true },
    });
    if (known) return known.name;
  }
  const front = await prisma.cardgeneral.findFirst({
    where: { name: { startsWith: `${name} // `, mode: "insensitive" } },
    select: { name: true },
  });
  return front?.name ?? null;
}

// Add imported cards ([{ name, quantity }]) to a wishlist. Every new entry
// accepts EVERY option — the customer narrows it afterwards if they care.
// Names already on the list are left alone (an import must not widen or
// reset what somebody already tuned), and names the catalogue does not know
// are reported back instead of silently dropped.
async function importCards(prisma, playerId, cards) {
  let added = 0;
  let existing = 0;
  const notfound = [];
  const shared = await sharedOptions(prisma);
  const seen = new Set();
  for (const { name, quantity } of cards) {
    const known = await catalogueName(prisma, name);
    if (!known) {
      notfound.push(name);
      continue;
    }
    // Two pasted spellings can land on one card ("Delver of Secrets" and its
    // full name); the first wins, like an entry already on the list.
    if (seen.has(known.toLowerCase())) continue;
    seen.add(known.toLowerCase());
    const already = await prisma.wishlist.findFirst({
      where: {
        playerid: playerId,
        name: { equals: known, mode: "insensitive" },
      },
      select: { id: true },
    });
    if (already) {
      existing++;
      continue;
    }
    await prisma.wishlist.create({
      data: {
        playerid: playerId,
        name: known,
        created: Math.round(Date.now() / 1000),
        quantity: readQuantity(quantity),
        ...(await allOptions(prisma, known, shared)),
      },
    });
    added++;
  }
  return { added, existing, notfound };
}

// Import a pasted deck list into the wishlist. Body: { text } — the plain
// list any deck site exports ("1 Sol Ring", one per line; see
// services/deckList.js).
const MAX_LIST_CHARS = 200000;
router.post(
  "/import-list",
  asyncHandler(async (req, res) => {
    const playerId = requirePlayerId(req);
    const text = req.body.text;
    if (typeof text !== "string" || text.length > MAX_LIST_CHARS) {
      return res.status(400).json({ message: messages.DECKLIST_EMPTY });
    }
    const { cards, truncated } = parseDeckList(text);
    if (!cards.length) {
      return res.status(400).json({ message: messages.DECKLIST_EMPTY });
    }
    const result = await importCards(req.prisma, playerId, cards);
    return res.status(200).json({ ...result, truncated });
  })
);

// Add a card name to the wishlist, optionally constrained from the start.
router.post(
  "/",
  [check("name").trim().notEmpty()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const playerId = requirePlayerId(req);
    const prisma = req.prisma;
    const name = String(req.body.name).trim();

    // Only accept names that exist in the card database — a typo would sit on
    // the list forever, never matching anything.
    const known = await prisma.cardgeneral.findFirst({
      where: { name: { equals: name, mode: "insensitive" } },
      select: { name: true },
    });
    if (!known) {
      return res.status(404).json({ message: messages.CARD_NOT_FOUND });
    }

    // What was asked for, restricted to real options for this card; a category
    // left out (or empty) means "all of them".
    const all = await allOptions(prisma, known.name);
    const asked = fillEmpty(
      {
        versions: onlyValid(readStrings(req.body.versions), all.versions),
        languageids: onlyValid(readIds(req.body.languageids), all.languageids),
        conditionids: onlyValid(readIds(req.body.conditionids), all.conditionids),
        variants: onlyValid(readStrings(req.body.variants), all.variants),
      },
      all
    );

    // Store Scryfall's spelling so entries collate regardless of what was typed.
    const existing = await prisma.wishlist.findFirst({
      where: {
        playerid: playerId,
        name: { equals: known.name, mode: "insensitive" },
      },
    });
    // One entry per name per player, so a second add for the same card widens
    // the entry it already has rather than failing.
    //
    // The widening is per category, because that is how the constraints are
    // modelled: adding a second printing to an entry that names one grade does
    // NOT produce two exact combinations, it produces every combination of the
    // two printings and that grade. Precision holds for the first add — which
    // is the case that matters, since the matcher then sets aside exactly the
    // copy that was clicked — and degrades honestly from there.
    if (existing) {
      const merged = await prisma.wishlist.update({
        where: { id: existing.id },
        data: {
          // Asking again never reduces what you asked for.
          quantity: Math.max(
            existing.quantity,
            readQuantity(req.body.quantity, existing.quantity)
          ),
          versions: union(existing.versions, asked.versions),
          languageids: union(existing.languageids, asked.languageids),
          conditionids: union(existing.conditionids, asked.conditionids),
          variants: union(existing.variants, asked.variants),
        },
      });
      return res.status(200).json({ ...merged, widened: true });
    }

    const entry = await prisma.wishlist.create({
      data: {
        playerid: playerId,
        name: known.name,
        created: Math.round(Date.now() / 1000),
        quantity: readQuantity(req.body.quantity),
        ...asked,
      },
    });

    return res.status(201).json(entry);
  })
);

// Buy a card that is on the shelf right now.
//
// The wishlist-then-matcher road exists for cards the shop does NOT have; for
// one it visibly does, waiting for the next matcher run only delays the
// obvious. So this raises the match itself and puts the copy straight into the
// customer's bag — reserved, and therefore off everyone else's inventory, in
// the same request. The pinned wishlist entry is still created first: a match
// is an answer to a wish, and the entry is what records exactly which copy was
// asked for if anything downstream has to be unwound.
router.post(
  "/buy",
  [check("cardid").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const playerId = requirePlayerId(req);
    const prisma = req.prisma;
    const cardid = parseInt(req.body.cardid, 10);

    const card = await prisma.card.findFirst({
      where: { id: cardid, approved: true, collection: { active: true } },
      include: {
        cardgeneral: { select: { name: true } },
        collection: { select: { playerid: true } },
      },
    });
    if (!card || !card.cardgeneral) {
      return res.status(404).json({ message: messages.CARD_NOT_FOUND });
    }

    // Is this the customer asking for their OWN consigned card back? That is a
    // withdrawal, not a purchase — raisePinnedMatch derives the kind from this
    // same ownership check, and a withdrawal is free, so the "not priced yet"
    // guard below only applies to actual purchases.
    const own = card.collection?.playerid === playerId;
    if (!own && card.price == null) {
      return res.status(400).json({ message: messages.CART_NOT_FOR_SALE });
    }

    await releaseExpiredOrders(prisma);
    const { reserved, offSale } = await availabilityFor(prisma, [card]);
    if (availableOf(card, reserved, offSale) < 1) {
      return res.status(400).json({ message: messages.ORDER_NOT_ENOUGH_STOCK });
    }

    // The pinned entry and its match — exactly what the next matcher run
    // would have raised for this copy. And that is ALL a buy does: the match
    // lands on the shop's "Cartas para apartar" queue, where a person picks
    // which physical copy to pull (the card may live in several containers)
    // and bags it. Bagging here instead skipped that step — the reservation
    // existed but nobody was told to walk to the shelf, and when the card had
    // several copies the system picked one arbitrarily. Asking again bumps
    // the wanted quantity: a second buy means a second copy.
    const match = await raisePinnedMatch(prisma, playerId, card, {
      bumpWanted: true,
    });

    // A withdrawal is the customer reclaiming their OWN card, and there is
    // nothing for the shop to confirm — so bag it straight away (unpulled).
    // That gives the customer an order to track (it shows in Pedidos as "being
    // prepared") and puts the copy on the shop's pull queue so someone fetches
    // it from their container. A purchase is left as a raised match instead,
    // to be confirmed with the customer on the match queue first.
    if (own) {
      try {
        await setAsideMatch(prisma, match.id, null, { pulled: false });
      } catch (err) {
        if (err instanceof MatchError) {
          return res.status(err.status).json({ message: err.message });
        }
        throw err;
      }
    }

    return res.status(201).json({
      message: own
        ? messages.WITHDRAW_REQUESTED
        : messages.CARD_RESERVED_FOR_YOU,
    });
  })
);

// Replace an entry's constraints.
//
// Each category is sent whole rather than patched. Omitting a category leaves
// it untouched; sending one that is empty (after dropping values that are not
// real options for this card) is refused — every category must accept at
// least one option.
router.put(
  "/:wishlistId",
  [check("wishlistId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const playerId = requirePlayerId(req);
    const prisma = req.prisma;
    const id = parseInt(req.params.wishlistId, 10);

    // Scoped to the owner so one customer cannot edit another's entry.
    const entry = await prisma.wishlist.findFirst({
      where: { id, playerid: playerId },
    });
    if (!entry) {
      return res.status(404).json({ message: messages.WISHLIST_NOT_FOUND });
    }

    const data = {};
    const sent = {
      versions: readStrings,
      languageids: readIds,
      conditionids: readIds,
      variants: readStrings,
    };
    const touched = Object.keys(sent).filter((k) => req.body[k] !== undefined);
    if (touched.length) {
      const all = await allOptions(prisma, entry.name);
      for (const key of touched) {
        const list = onlyValid(sent[key](req.body[key]), all[key]);
        if (!list.length) {
          return res
            .status(400)
            .json({ message: messages.WISHLIST_EMPTY_CATEGORY });
        }
        data[key] = list;
      }
    }
    if (req.body.quantity !== undefined) {
      data.quantity = readQuantity(req.body.quantity, entry.quantity);
    }
    if (req.body.autobuy !== undefined) {
      data.autobuy = req.body.autobuy === true;
    }
    if (!Object.keys(data).length) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }

    const updated = await prisma.wishlist.update({ where: { id }, data });
    return res.status(200).json(updated);
  })
);

// Remove an entry.
router.delete(
  "/:wishlistId",
  [check("wishlistId").isNumeric()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: messages.PARAMETERS_ERROR });
    }
    const playerId = requirePlayerId(req);
    const prisma = req.prisma;
    const id = parseInt(req.params.wishlistId, 10);

    // Scoped to the owner so one customer cannot delete another's entry.
    const entry = await prisma.wishlist.findFirst({
      where: { id, playerid: playerId },
    });
    if (!entry) {
      return res.status(404).json({ message: messages.WISHLIST_NOT_FOUND });
    }

    await prisma.wishlist.delete({ where: { id } });
    return res.status(200).json({ message: messages.WISHLIST_REMOVED });
  })
);

export { matches };
export default router;
