const express = require('express');
const { db, logAudit, dropUnusedDeckWants } = require('../db');

const router = express.Router();

// A small API for scripts/dashboards outside the browser, gated by a personal bearer token
// (Settings -> Personal API Token) instead of the session cookie the rest of the app uses.
// Read-only by default, to keep the blast radius of a leaked token small. The only writes are the deck endpoints, for
// tokens with "Can edit decks" turned on, and POST /cards/adjust, for tokens with "Can edit collection".
function requireApiToken(req, res, next) {
  const header = req.headers.authorization || '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7) : null;
  const token = bearer || req.query.token;
  if (!token) return res.status(401).json({ error: 'API token required (Authorization: Bearer <token>, or ?token=)' });
  const row = db.prepare('SELECT * FROM api_tokens WHERE token = ?').get(token);
  if (!row) return res.status(401).json({ error: 'invalid token' });
  db.prepare(`UPDATE api_tokens SET last_used_at = datetime('now') WHERE id = ?`).run(row.id);
  req.apiUserId = row.user_id;
  req.apiCanEditDecks = !!row.can_edit_decks;
  req.apiCanEditCollection = !!row.can_edit_collection;
  next();
}

function requireCollectionWrite(req, res, next) {
  if (!req.apiCanEditCollection) {
    return res.status(403).json({ error: 'This API token can\'t change your collection. Turn on "Can edit collection" for it in Settings -> Personal API Token.' });
  }
  next();
}

function requireDeckWrite(req, res, next) {
  if (!req.apiCanEditDecks) {
    return res.status(403).json({ error: 'This API token is read-only. Turn on "Can edit decks" for it in Settings -> Personal API Token.' });
  }
  next();
}

router.use(requireApiToken);

// Each card's photo (its first front image, else its first image) as a path under /images, or null
function withImages(cards) {
  if (!cards.length) return cards;
  const rows = db.prepare(`SELECT card_id, filename FROM card_images WHERE card_id IN (${cards.map(() => '?').join(',')})
    ORDER BY CASE side WHEN 'front' THEN 0 ELSE 1 END, id`).all(...cards.map((c) => c.id));
  const first = {};
  for (const r of rows) if (!(r.card_id in first)) first[r.card_id] = `/images/${r.filename}`;
  return cards.map((c) => ({ ...c, image: first[c.id] || null }));
}

router.get('/cards', (req, res) => {
  const { q, category, status, limit = 500, offset = 0 } = req.query;
  const where = ['user_id = @userId'];
  const params = { userId: req.apiUserId };
  if (q) { where.push(`(player_or_character LIKE @q OR set_name LIKE @q OR team_or_set LIKE @q)`); params.q = `%${q}%`; }
  if (category) { where.push('category = @category'); params.category = category; }
  if (status) { where.push('status = @status'); params.status = status; }
  params.limit = Number(limit);
  params.offset = Number(offset);
  const sql = `SELECT * FROM cards WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT @limit OFFSET @offset`;
  res.json(withImages(db.prepare(sql).all(params)));
});

router.get('/cards/:id', (req, res) => {
  const card = db.prepare('SELECT * FROM cards WHERE id = ? AND user_id = ?').get(req.params.id, req.apiUserId);
  if (!card) return res.status(404).json({ error: 'not found' });
  res.json(withImages([card])[0]);
});

router.get('/dashboard', (req, res) => {
  const totals = db.prepare(`
    SELECT COUNT(*) as card_lines, COALESCE(SUM(quantity), 0) as total_quantity,
      COALESCE(SUM(cost_basis), 0) as total_cost, COALESCE(SUM(current_value * quantity), 0) as total_value
    FROM cards WHERE status != 'sold' AND user_id = ?
  `).get(req.apiUserId);
  res.json(totals);
});

// Decks with their cards inline: [{ ...deck, cards: [{ card_id, quantity }] }]. card_id is the
// same id GET /cards returns, so a client that synced the collection can map deck cards to it.
function deckCards(deckId) {
  return db.prepare('SELECT card_id, SUM(quantity) as quantity FROM deck_cards WHERE deck_id = ? GROUP BY card_id').all(deckId);
}

router.get('/decks', (req, res) => {
  const decks = db.prepare('SELECT * FROM decks WHERE user_id = ? ORDER BY updated_at DESC').all(req.apiUserId);
  res.json(decks.map((d) => ({ ...d, cards: deckCards(d.id) })));
});

router.get('/decks/:id', (req, res) => {
  const deck = db.prepare('SELECT * FROM decks WHERE id = ? AND user_id = ?').get(req.params.id, req.apiUserId);
  if (!deck) return res.status(404).json({ error: 'not found' });
  res.json({ ...deck, cards: deckCards(deck.id) });
});

// --- Deck writes (tokens with can_edit_decks) --------------------------------------------

router.post('/decks', requireDeckWrite, (req, res) => {
  const { name, sport_or_game = null, notes = null, published_from = null } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name required' });
  const info = db.prepare("INSERT INTO decks (user_id, name, category, sport_or_game, notes, published_from) VALUES (?, ?, 'tcg', ?, ?, ?)")
    .run(req.apiUserId, name, sport_or_game, notes, published_from);
  logAudit({ userId: req.apiUserId, action: 'create', entityType: 'deck', entityId: info.lastInsertRowid, details: `${name} (API)` });
  const deck = db.prepare('SELECT * FROM decks WHERE id = ?').get(info.lastInsertRowid);
  res.status(201).json({ ...deck, cards: [] });
});

// A wanted card row for a card the deck uses but the user doesn't own; an existing wanted row
// for the same card is reused, so pushing the same deck twice doesn't pile up duplicates. A new one is deck-made
// (want_source 'deck'): the deck lists it, the Want List doesn't, and it goes once no deck uses it.
function wantedCardId(userId, w) {
  const same = db.prepare(`SELECT id, quantity FROM cards WHERE user_id = ? AND status = 'wanted' AND category = 'tcg'
    AND COALESCE(sport_or_game, '') = ? AND COALESCE(player_or_character, '') = ? AND COALESCE(set_name, '') = ?
    AND COALESCE(card_number, '') = ?`).get(userId, w.sport_or_game || '', w.name || '', w.set_name || '', w.card_number || '');
  const qty = Math.max(1, Number(w.quantity) || 1);
  if (same) {
    if (same.quantity < qty) db.prepare(`UPDATE cards SET quantity = ?, updated_at = datetime('now') WHERE id = ?`).run(qty, same.id);
    return same.id;
  }
  return db.prepare(`INSERT INTO cards (user_id, category, sport_or_game, player_or_character, team_or_set, set_name, card_number,
    quantity, status, want_source, notes) VALUES (?, 'tcg', ?, ?, ?, ?, ?, ?, 'wanted', 'deck', 'Added by a deck pushed over the API')`)
    .run(userId, w.sport_or_game || null, w.name, w.set_name || null, w.set_name || null, w.card_number || null, qty).lastInsertRowid;
}

// Replace a deck's name/notes (if given) and its whole card list:
//   { name?, notes?, cards: [{ card_id, quantity }], wanted: [{ name, set_name, card_number, sport_or_game, quantity }],
//     expected_updated_at?, published_from? }
// published_from (e.g. "the deck tester") makes the deck a read-only copy in card-hub; null makes it editable again.
// cards are the user's own card rows; wanted entries become (or reuse) wanted card rows and go in the deck too.
// If expected_updated_at is given and the deck has changed since, nothing is written: 409 with the current deck.
router.put('/decks/:id', requireDeckWrite, (req, res) => {
  const deck = db.prepare('SELECT * FROM decks WHERE id = ? AND user_id = ?').get(req.params.id, req.apiUserId);
  if (!deck) return res.status(404).json({ error: 'not found' });
  const { name, notes, cards = [], wanted = [], expected_updated_at, published_from } = req.body || {};
  if (!Array.isArray(cards) || !Array.isArray(wanted)) return res.status(400).json({ error: 'cards and wanted must be arrays' });
  if (expected_updated_at && expected_updated_at !== deck.updated_at) {
    return res.status(409).json({ error: 'deck changed in card-hub since you last synced it', deck: { ...deck, cards: deckCards(deck.id) } });
  }
  for (const c of cards) {
    if (!Number.isInteger(Number(c.quantity)) || Number(c.quantity) < 1) return res.status(400).json({ error: `bad quantity for card ${c.card_id}` });
    if (!db.prepare('SELECT 1 FROM cards WHERE id = ? AND user_id = ?').get(c.card_id, req.apiUserId)) {
      return res.status(400).json({ error: `card ${c.card_id} is not in your collection` });
    }
  }
  for (const w of wanted) if (!w.name) return res.status(400).json({ error: 'each wanted card needs a name' });
  const write = db.transaction(() => {
    const qty = new Map();
    for (const c of cards) qty.set(Number(c.card_id), (qty.get(Number(c.card_id)) || 0) + Number(c.quantity));
    let added = 0;
    for (const w of wanted) {
      const before = db.prepare("SELECT COUNT(*) AS n FROM cards WHERE user_id = ? AND status = 'wanted'").get(req.apiUserId).n;
      const id = Number(wantedCardId(req.apiUserId, w));
      added += db.prepare("SELECT COUNT(*) AS n FROM cards WHERE user_id = ? AND status = 'wanted'").get(req.apiUserId).n - before;
      qty.set(id, (qty.get(id) || 0) + Math.max(1, Number(w.quantity) || 1));
    }
    db.prepare('DELETE FROM deck_cards WHERE deck_id = ?').run(deck.id);
    const ins = db.prepare('INSERT INTO deck_cards (deck_id, card_id, quantity) VALUES (?, ?, ?)');
    for (const [id, q] of qty) ins.run(deck.id, id, q);
    const fields = { name: name ?? deck.name, notes: notes === undefined ? deck.notes : notes };
    db.prepare(`UPDATE decks SET name = ?, notes = ?, published_from = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(fields.name, fields.notes, published_from === undefined ? deck.published_from : published_from, deck.id);
    dropUnusedDeckWants(req.apiUserId);
    return added;
  });
  const wantedAdded = write();
  logAudit({ userId: req.apiUserId, action: 'update', entityType: 'deck', entityId: deck.id,
    details: `cards replaced over the API (${cards.length} owned, ${wanted.length} wanted)` });
  const updated = db.prepare('SELECT * FROM decks WHERE id = ?').get(deck.id);
  res.json({ ...updated, cards: deckCards(deck.id), wanted_added: wantedAdded });
});

// The deck's deck-made wanted cards (ones it uses that the user doesn't own) go on the user's Want List, noted with the
// deck's name; they then stay when no deck uses them. -> { moved, deck }
router.post('/decks/:id/want-missing', requireDeckWrite, (req, res) => {
  const deck = db.prepare('SELECT * FROM decks WHERE id = ? AND user_id = ?').get(req.params.id, req.apiUserId);
  if (!deck) return res.status(404).json({ error: 'not found' });
  const { changes } = db.prepare(`UPDATE cards SET want_source = NULL, notes = ?, updated_at = datetime('now')
    WHERE user_id = ? AND status = 'wanted' AND want_source = 'deck' AND id IN (SELECT card_id FROM deck_cards WHERE deck_id = ?)`)
    .run(`Wanted for deck ${deck.name}`, req.apiUserId, deck.id);
  logAudit({ userId: req.apiUserId, action: 'update', entityType: 'deck', entityId: deck.id, details: `${changes} missing cards to the Want List (API)` });
  res.json({ moved: changes, deck: { ...deck, cards: deckCards(deck.id) } });
});

// --- Collection writes (tokens with can_edit_collection) ---------------------------------

// One more or one fewer owned copy of a printing: { delta: 1 | -1, name, set_name?, card_number?, sport_or_game?, tcgdex_id? }
// Rows match by tcgdex_id, else by name/set/number on a row with no tcgdex_id (which then gets it).
// +1: an ungraded, unlisted, unconsigned owned row of it gains a copy; else a wanted row of it becomes owned (one copy
// splits off if it wants more); else its archived row comes back; else a new owned row. -1: the plain owned row with the most copies loses one, and its
// last copy is archived rather than deleted, so its photos, values and history stay. Graded, listed and consigned
// copies are never changed here. -> { action, card } (card with image); 404 for a -1 with no plain owned copy.
router.post('/cards/adjust', requireCollectionWrite, (req, res) => {
  const { delta, name, set_name = null, card_number = null, sport_or_game = null, tcgdex_id = null } = req.body || {};
  if (delta !== 1 && delta !== -1) return res.status(400).json({ error: 'delta must be 1 or -1' });
  if (!name) return res.status(400).json({ error: 'name required' });
  const p = { u: req.apiUserId, tid: tcgdex_id || null, name, set: set_name || '', num: card_number || '' };
  const match = `user_id = @u AND category = 'tcg' AND (tcgdex_id = @tid OR (tcgdex_id IS NULL
    AND COALESCE(player_or_character, '') = @name AND COALESCE(set_name, '') = @set AND COALESCE(card_number, '') = @num))`;
  const plain = `status = 'owned' AND is_graded = 0 AND is_consigned = 0`;
  const touch = (id, sql, args = {}) => db.prepare(`UPDATE cards SET ${sql}, tcgdex_id = COALESCE(tcgdex_id, @tid),
    updated_at = datetime('now') WHERE id = @id`).run({ ...args, id, tid: p.tid });
  const run = db.transaction(() => {
    const own = db.prepare(`SELECT * FROM cards WHERE ${match} AND ${plain} ORDER BY quantity DESC, id LIMIT 1`).get(p);
    if (delta === -1) {
      if (!own) return null;
      if (own.quantity > 1) { touch(own.id, 'quantity = quantity - 1'); return { action: 'removed', id: own.id }; }
      touch(own.id, "status = 'archived'");
      return { action: 'archived', id: own.id };
    }
    if (own) { touch(own.id, 'quantity = quantity + 1'); return { action: 'added', id: own.id }; }
    const want = db.prepare(`SELECT * FROM cards WHERE ${match} AND status = 'wanted' ORDER BY want_source IS NULL DESC, id LIMIT 1`).get(p);
    if (want && want.quantity <= 1) {
      touch(want.id, "status = 'owned', want_source = NULL, quantity = 1");
      return { action: 'wanted_now_owned', id: want.id };
    }
    if (want) touch(want.id, 'quantity = quantity - 1');
    const gone = !want && db.prepare(`SELECT * FROM cards WHERE ${match} AND status = 'archived' AND is_graded = 0
      ORDER BY updated_at DESC LIMIT 1`).get(p);
    if (gone) {               // a -1 then +1 (or a card back from a trade) brings back the same row, photos and all
      touch(gone.id, "status = 'owned', quantity = 1");
      return { action: 'restored', id: gone.id };
    }
    const id = db.prepare(`INSERT INTO cards (user_id, category, sport_or_game, player_or_character, team_or_set, set_name,
      card_number, quantity, status, tcgdex_id, notes) VALUES (@u, 'tcg', @game, @name, @setOrNull, @setOrNull, @numOrNull, 1,
      'owned', @tid, 'Added from a deck builder over the API')`).run({ ...p, game: sport_or_game, setOrNull: set_name || null,
      numOrNull: card_number || null }).lastInsertRowid;
    return { action: 'added_new', id: Number(id) };
  });
  const done = run();
  if (!done) return res.status(404).json({ error: `no plain owned copy of ${name} to remove (graded, listed and consigned copies are changed in card-hub)` });
  logAudit({ userId: req.apiUserId, action: 'update', entityType: 'card', entityId: done.id, details: `${done.action} 1 over the API` });
  res.json({ action: done.action, card: withImages([db.prepare('SELECT * FROM cards WHERE id = ?').get(done.id)])[0] });
});

module.exports = router;
