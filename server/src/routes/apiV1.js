const express = require('express');
const { db, logAudit } = require('../db');

const router = express.Router();

// A small API for scripts/dashboards outside the browser, gated by a personal bearer token
// (Settings -> Personal API Token) instead of the session cookie the rest of the app uses.
// Read-only by default, to keep the blast radius of a leaked token small. The only writes are
// the deck endpoints at the bottom, and only for tokens with "Can edit decks" turned on.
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
  const { name, sport_or_game = null, notes = null } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name required' });
  const info = db.prepare("INSERT INTO decks (user_id, name, category, sport_or_game, notes) VALUES (?, ?, 'tcg', ?, ?)")
    .run(req.apiUserId, name, sport_or_game, notes);
  logAudit({ userId: req.apiUserId, action: 'create', entityType: 'deck', entityId: info.lastInsertRowid, details: `${name} (API)` });
  const deck = db.prepare('SELECT * FROM decks WHERE id = ?').get(info.lastInsertRowid);
  res.status(201).json({ ...deck, cards: [] });
});

// A wanted card row for a card the deck uses but the user doesn't own; an existing wanted row
// for the same card is reused, so pushing the same deck twice doesn't pile up duplicates.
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
    quantity, status, notes) VALUES (?, 'tcg', ?, ?, ?, ?, ?, ?, 'wanted', 'Added by a deck pushed over the API')`)
    .run(userId, w.sport_or_game || null, w.name, w.set_name || null, w.set_name || null, w.card_number || null, qty).lastInsertRowid;
}

// Replace a deck's name/notes (if given) and its whole card list:
//   { name?, notes?, cards: [{ card_id, quantity }], wanted: [{ name, set_name, card_number, sport_or_game, quantity }],
//     expected_updated_at? }
// cards are the user's own card rows; wanted entries become (or reuse) wanted card rows and go in the deck too.
// If expected_updated_at is given and the deck has changed since, nothing is written: 409 with the current deck.
router.put('/decks/:id', requireDeckWrite, (req, res) => {
  const deck = db.prepare('SELECT * FROM decks WHERE id = ? AND user_id = ?').get(req.params.id, req.apiUserId);
  if (!deck) return res.status(404).json({ error: 'not found' });
  const { name, notes, cards = [], wanted = [], expected_updated_at } = req.body || {};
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
    db.prepare(`UPDATE decks SET name = ?, notes = ?, updated_at = datetime('now') WHERE id = ?`).run(fields.name, fields.notes, deck.id);
    return added;
  });
  const wantedAdded = write();
  logAudit({ userId: req.apiUserId, action: 'update', entityType: 'deck', entityId: deck.id,
    details: `cards replaced over the API (${cards.length} owned, ${wanted.length} wanted)` });
  const updated = db.prepare('SELECT * FROM decks WHERE id = ?').get(deck.id);
  res.json({ ...updated, cards: deckCards(deck.id), wanted_added: wantedAdded });
});

module.exports = router;
