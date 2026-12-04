// Reading a pasted deck list, for importing its cards into a wishlist.
//
// The plain-text shape every deck site exports (Moxfield's "Copy for MTGO /
// Arena", Archidekt, ManaBox, MTGO itself): one card per line, an optional
// count in front.
//
//   1 Sol Ring
//   2x Lightning Bolt
//   1 Sol Ring (CMM) 410 *F*     ← Arena style: set, collector number, finish
//   Counterspell                 ← no count means one
//
// Section headers ("Deck", "Commander", "Sideboard:", "// Lands") are skipped.
// A Maybeboard / Considering section is dropped whole: those are thoughts,
// not wants. The set and finish marks are
// read off and ignored — an imported entry accepts every option anyway.
//
// Replaced importing by Moxfield link: their API started refusing our server
// (Cloudflare 403, 2026-12-04). A pasted list depends on nobody.

// Lines kept from one paste. A 100-card deck is ~100 lines; a big cube or a
// collection dump stays well under this.
export const MAX_LINES = 1000;

const HEADER =
  /^(deck|main ?deck|mainboard|commanders?|companions?|sideboard|side ?board|about|tokens?)\s*:?$/i;
const DROPPED_SECTION = /^(maybe ?board|maybe|considering|wishlist)\s*:?$/i;
// "(SET) 123", "[SET] 123", "*F*", "*E*" and anything after them.
const PRINTING_TAIL = /\s+(\(|\[|\*[A-Z]\*).*$/;

// [{ name, quantity }], one row per name (counts summed, first spelling
// kept), plus how many lines were cut off by MAX_LINES.
export function parseDeckList(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const wanted = new Map();
  let skipping = false;
  let read = 0;
  let truncated = 0;

  for (const raw of lines) {
    const line = raw.trim();
    // A blank line ends a dropped section: MTGO exports separate boards with
    // one, and nothing follows a maybeboard header but its own cards.
    if (!line) {
      skipping = false;
      continue;
    }
    if (DROPPED_SECTION.test(line)) {
      skipping = true;
      continue;
    }
    if (line.startsWith("//") || line.startsWith("#") || HEADER.test(line)) {
      // A new header also ends a dropped section.
      skipping = DROPPED_SECTION.test(line.replace(/^(\/\/|#)\s*/, ""));
      continue;
    }
    if (skipping) continue;

    if (read >= MAX_LINES) {
      truncated++;
      continue;
    }
    read++;

    // "SB: 2 Duress" — MTGO's inline sideboard mark.
    let rest = line.replace(/^SB:\s*/i, "");
    let quantity = 1;
    const count = rest.match(/^(\d{1,3})\s*x?\s+(.+)$/i);
    if (count) {
      quantity = parseInt(count[1], 10);
      rest = count[2];
    }
    const name = rest.replace(PRINTING_TAIL, "").trim();
    if (!name || quantity < 1) continue;

    const key = name.toLowerCase();
    const prior = wanted.get(key);
    wanted.set(key, {
      name: prior?.name ?? name,
      quantity: (prior?.quantity ?? 0) + quantity,
    });
  }

  return { cards: [...wanted.values()], truncated };
}

// Candidate catalogue spellings for one pasted name, most literal first.
// Arena writes a double-faced card by its front face only ("Delver of
// Secrets"), and some exports write split cards as "Fire/Ice"; the catalogue
// stores both as "A // B".
export function nameVariants(name) {
  const variants = [name];
  if (!name.includes("//") && /\s*\/\s*/.test(name)) {
    variants.push(name.split(/\s*\/\s*/).join(" // "));
  }
  return variants;
}
