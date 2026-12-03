// Ingest CardKingdom reference prices straight from CardKingdom's public
// pricelist (https://api.cardkingdom.com/api/v2/pricelist).
//
// This replaced the MTGJSON import (services/priceSync.mjs) on 2026-12-03.
// That code is kept, untouched and uninvoked, as the fallback if this
// undocumented endpoint ever changes or disappears: re-enable `sync:prices` in
// the Heroku Scheduler and disable `sync:ckprices`. Both write the same
// `cardprice` rows (source "cardkingdom") and log under the same syncrun source,
// so everything downstream is indifferent to which one ran.
//
// Why it is better than MTGJSON:
//   * Fresh: CardKingdom re-serves the file hourly and regenerates its content
//     several times a day; MTGJSON's daily build is already a day old when it
//     lands.
//   * Each row carries its Scryfall id, so no uuid mapping is needed and the
//     ~6.6k printings MTGJSON could not map get priced.
//   * It quotes a price even when CardKingdom is out of stock, which MTGJSON
//     drops. We take it: an out-of-stock quote is still CardKingdom's price.
//
// The run is meant to be scheduled every 10 minutes and to do nothing almost
// every time:
//   1. A conditional GET (If-Modified-Since the Last-Modified we saw last)
//      answers 304 with no body when nothing changed. Nothing is logged then —
//      144 "skipped" rows a day would bury the runs that matter.
//   2. If the file did change, its `meta.created_at` is compared with the last
//      run's before any price is read.
//   3. Only rows whose price actually moved are written, so an hourly refresh
//      touches a few thousand rows instead of rewriting ~150k (the production
//      database is small and pays for dead tuples).
//   4. CardKingdom rate-limits per hour (about ten requests in a few minutes
//      earned a 429 with Retry-After ~3600). Six scheduled runs an hour fit;
//      a 429 is treated as "try next time", not as a failure.
//
// Memory: the npm script caps the heap at 256MB. Node otherwise sizes its heap
// from the host's RAM, not the dyno's, and lets garbage from the stream pile up
// past an Eco dyno's 512MB; capped, a full run peaks around 370MB RSS.
//
// Mapping rules, agreed 2026-12-03:
//   * Only the NM price is taken (`condition_values.nm_price`, falling back to
//     `price_retail`); other grades come from our own `cardcondition`
//     multipliers, as before.
//   * Finish: is_foil false -> nonfoil; foil whose variation says "Foil Etched"
//     -> etched; any other foil -> foil.
//   * Rows without a scryfall_id are skipped.
//   * A finish the listed printing does not have moves to its ★ sibling
//     (CK quotes 8ED "188★" foils under the non-foil "188"); see flush().
//   * Several CardKingdom listings can carry the same Scryfall id and finish
//     (The List / Mystery Booster reprints, collector's-edition and promo
//     mix-ups). They share ONE price: the plain listing wins over a The List
//     one, then a listing with no variation, then the cheaper.
//   * Buylist: CardKingdom quotes a buy price even for cards it is not buying.
//     qty_buying = 0 is stored as "no buylist", which is what MTGJSON did and
//     what keeps the shop from offering to buy at a price CK would not pay.
//   * A printing CardKingdom stops listing keeps its last reference: nothing
//     here ever deletes or nulls a cardprice row for a missing listing.
import { applyReferencePrices } from "./pricing.js";

const PRICELIST_URL =
  process.env.CK_PRICELIST_URL || "https://api.cardkingdom.com/api/v2/pricelist";
const HEADERS = { "User-Agent": "mghsingles/1.0 (price sync)" };

// Must match services/pricing.js and the admin routes.
const SOURCE = "cardkingdom";
// The syncrun source both price importers log under (admin /syncstatus).
export const RUN_SOURCE = "cardkingdom_prices";
const BATCH = 500;
const THE_LIST = "Mystery Booster/The List";

const nowSeconds = () => Math.round(Date.now() / 1000);

// --- streaming the file ---------------------------------------------------

// The file is ~70MB of JSON. JSON.parse on the whole of it peaks above 400MB,
// which is most of an Eco dyno. Instead the body is scanned as it arrives and
// each listing is parsed on its own, so only the compact result stays in
// memory. The format is flat and stable — {"meta":{...},"data":[{...},...]} —
// and the scanner only needs to track strings and nesting to find where each
// object at those two positions begins and ends.
async function* scanPricelist(body) {
  const decoder = new TextDecoder();
  const stack = []; // open containers: "{" or "["
  let inString = false;
  let escaped = false;
  let capture = null; // { kind, depth, parts, start } while inside a wanted object

  for await (const bytes of body) {
    const chunk = decoder.decode(bytes, { stream: true });
    let start = capture ? 0 : -1;
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{" || ch === "[") {
        // meta: the object directly inside the root object.
        // a listing: an object directly inside the array inside the root.
        if (!capture && ch === "{") {
          if (stack.length === 1) capture = { kind: "meta", depth: 1, parts: [] };
          else if (stack.length === 2 && stack[1] === "[")
            capture = { kind: "row", depth: 2, parts: [] };
          if (capture) start = i;
        }
        stack.push(ch);
      } else if (ch === "}" || ch === "]") {
        stack.pop();
        if (capture && ch === "}" && stack.length === capture.depth) {
          capture.parts.push(chunk.slice(start, i + 1));
          yield { kind: capture.kind, value: JSON.parse(capture.parts.join("")) };
          capture = null;
          start = -1;
        }
      }
    }
    if (capture) capture.parts.push(chunk.slice(start));
  }
  if (stack.length || capture) throw new Error("pricelist: truncated JSON");
}

// --- mapping --------------------------------------------------------------

function finishOf(row) {
  if (row.is_foil !== "true" && row.is_foil !== true) return "nonfoil";
  return /foil etched/i.test(row.variation ?? "") ? "etched" : "foil";
}

// A positive price as a 2dp string, or null. Strings stay strings so Postgres
// parses the decimal exactly.
function priceOf(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n.toFixed(2) : null;
}

// Lower is better. Decides which listing speaks for a shared Scryfall id:
// a The List reprint loses to anything, then a variation loses to the plain
// listing. Ties go to the cheaper quote in better().
function rank(row) {
  return (row.edition === THE_LIST ? 2 : 0) + (row.variation ? 1 : 0);
}
function better(a, b) {
  if (a.rank !== b.rank) return a.rank < b.rank;
  return Number(a.retail ?? Infinity) < Number(b.retail ?? Infinity);
}

// --- the run --------------------------------------------------------------

export async function syncCardKingdomPrices(
  prisma,
  { log = () => {}, force = false } = {}
) {
  const started = nowSeconds();

  const last = await prisma.syncrun.findFirst({
    where: { source: RUN_SOURCE, ok: true },
    orderBy: { started: "desc" },
  });

  const headers = { ...HEADERS };
  if (!force && last?.bulkid) headers["If-Modified-Since"] = last.bulkid;
  const res = await fetch(PRICELIST_URL, {
    headers,
    signal: AbortSignal.timeout(5 * 60 * 1000),
  });
  if (res.status === 304) {
    log(`pricelist: unchanged since ${last.bulkid}`);
    return { status: "unchanged", started };
  }
  if (res.status === 429) {
    // CardKingdom rate-limits per hour (Retry-After: ~3600 after about ten
    // requests in a few minutes). The 10-minute schedule stays under it; if a
    // manual run pushes it over, the next scheduled run simply tries again.
    // Not a failure: logging one would page nobody and only bury real errors.
    log(`pricelist: rate limited, retry after ${res.headers.get("retry-after")}s`);
    return { status: "rate_limited", started };
  }
  if (!res.ok) throw new Error(`${PRICELIST_URL}: HTTP ${res.status}`);
  const lastModified = res.headers.get("last-modified");

  let createdAt = null;
  let listings = 0;
  let noScryfall = 0;
  const chosen = new Map(); // `${scryfallid}|${finish}` -> { rank, retail, buylist }

  let sameContent = false;
  for await (const item of scanPricelist(res.body)) {
    if (item.kind === "meta") {
      createdAt = item.value?.created_at ?? null;
      if (!force && createdAt && last?.bulkupdated === createdAt) {
        // The file was re-served (new Last-Modified) with the same content.
        // Leaving the loop cancels the download.
        sameContent = true;
        break;
      }
      log(`pricelist: created ${createdAt}, downloading`);
      continue;
    }

    const row = item.value;
    listings++;
    if (!row.scryfall_id) {
      noScryfall++;
      continue;
    }
    // Only what is needed is kept: holding 150k parsed listings would undo
    // the point of streaming.
    const candidate = {
      rank: rank(row),
      retail: priceOf(row.condition_values?.nm_price) ?? priceOf(row.price_retail),
      buylist: Number(row.qty_buying) > 0 ? priceOf(row.price_buy) : null,
    };
    if (candidate.retail === null && candidate.buylist === null) continue;
    const key = `${row.scryfall_id}|${finishOf(row)}`;
    const current = chosen.get(key);
    if (!current || better(candidate, current)) chosen.set(key, candidate);
  }
  if (sameContent) {
    // Recorded as a skip so the next conditional GET uses the new date.
    await prisma.syncrun.create({
      data: {
        source: RUN_SOURCE,
        bulkid: lastModified,
        bulkupdated: createdAt,
        skipped: true,
        ok: true,
        started,
        finished: nowSeconds(),
      },
    });
    log(`pricelist: re-served but unchanged (created ${createdAt})`);
    return { status: "unchanged", started };
  }
  if (!createdAt) throw new Error("pricelist: no meta.created_at in the file");
  log(
    `pricelist: ${listings} listing(s), ${chosen.size} distinct price(s) ` +
      `(${noScryfall} without a Scryfall id)`
  );

  // Write only what moved, and let Postgres decide what that is: loading the
  // ~150k stored references into Node to compare would cost more memory than
  // the whole download. The join drops printings we do not have (cardprice
  // has a foreign key to cardgeneral), and the WHERE on the conflict branch
  // skips identical rows, so they are not rewritten at all. The affected-row
  // count is then exactly the inserted plus changed references.
  //
  // A missing NM quote (practically never happens) keeps the stored one. A
  // missing buylist means CardKingdom is not buying and is stored as such;
  // pricing.js never clears a card's buy price because of it.
  const updated = nowSeconds();
  let rows = [];
  let written = 0;
  const flush = async () => {
    if (!rows.length) return;
    const values = [];
    const tuples = rows.map((row, n) => {
      const b = n * 4;
      values.push(...row);
      return `($${b + 1},$${b + 2},$${b + 3}::numeric,$${b + 4}::numeric)`;
    });
    const pricedate = values.length + 1;
    // Star printings: Scryfall gives the foil of many older cards its own
    // printing ("188★", foil-only), but CardKingdom quotes that foil under the
    // NON-foil printing's id. When the listed printing lacks the finish, the
    // price goes to its ★ sibling (same set, name, number + "★") that has it.
    // DISTINCT ON keeps one row per target if CK ever lists both, preferring
    // the direct match, since an upsert cannot touch one row twice.
    written += await prisma.$executeRawUnsafe(
      `INSERT INTO cardprice (scryfallid, source, finish, retail, buylist, currency, pricedate, updated)
       SELECT DISTINCT ON (t.scryfallid, v.finish)
              t.scryfallid, '${SOURCE}', v.finish, v.retail, v.buylist, 'USD', $${pricedate}, ${updated}
       FROM (VALUES ${tuples.join(",")}) AS v(scryfallid, finish, retail, buylist)
       JOIN cardgeneral c ON c.scryfallid = v.scryfallid
       LEFT JOIN cardgeneral s
         ON NOT (v.finish = ANY(c.finishes))
        AND s.cardsetcode = c.cardsetcode
        AND s.name = c.name
        AND s.collectornumber = c.collectornumber || '★'
        AND v.finish = ANY(s.finishes)
       CROSS JOIN LATERAL (SELECT COALESCE(s.scryfallid, c.scryfallid) AS scryfallid) t
       ORDER BY t.scryfallid, v.finish, (s.scryfallid IS NOT NULL)
       ON CONFLICT (scryfallid, source, finish) DO UPDATE SET
         retail    = COALESCE(EXCLUDED.retail, cardprice.retail),
         buylist   = EXCLUDED.buylist,
         currency  = EXCLUDED.currency,
         pricedate = EXCLUDED.pricedate,
         updated   = EXCLUDED.updated
       WHERE cardprice.retail IS DISTINCT FROM COALESCE(EXCLUDED.retail, cardprice.retail)
          OR cardprice.buylist IS DISTINCT FROM EXCLUDED.buylist`,
      ...values,
      createdAt
    );
    rows = [];
  };

  for (const [key, { retail, buylist }] of chosen) {
    const [scryfallid, finish] = key.split("|");
    rows.push([scryfallid, finish, retail, buylist]);
    if (rows.length >= BATCH) await flush();
  }
  await flush();
  log(`prices: ${written} reference(s) changed`);

  // Derive the shop's own prices from the references (locks, pins, floors).
  const applied = written
    ? await applyReferencePrices(prisma, { log })
    : { considered: 0, sell: 0, buy: 0 };

  return {
    status: "updated",
    started,
    finished: nowSeconds(),
    createdAt,
    lastModified,
    written,
    applied,
  };
}

export default syncCardKingdomPrices;
