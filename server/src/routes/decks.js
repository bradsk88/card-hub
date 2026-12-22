const express = require('express');
const { db, logAudit, dropUnusedDeckWants } = require('../db');

const router = express.Router();

function ownedDeck(id, userId) {
  return db.prepare('SELECT * FROM decks WHERE id = ? AND user_id = ?').get(id, userId);
}

// A published deck is a copy of one edited elsewhere: 403 with where to edit it, else the deck (or a 404 sent)
function editableDeck(req, res) {
  const deck = ownedDeck(req.params.id, req.session.userId);
  if (!deck) { res.status(404).json({ error: 'not found' }); return null; }
  if (deck.published_from) { res.status(403).json({ error: `Published from ${deck.published_from}: edit it there` }); return null; }
  return deck;
}

router.get('/', (req, res) => {
  const decks = db.prepare('SELECT * FROM decks WHERE user_id = ? ORDER BY updated_at DESC').all(req.session.userId);
  const withCounts = decks.map((d) => {
    const { n } = db.prepare('SELECT COALESCE(SUM(quantity),0) as n FROM deck_cards WHERE deck_id = ?').get(d.id);
    return { ...d, card_count: n };
  });
  res.json(withCounts);
});

router.get('/:id', (req, res) => {
  const deck = ownedDeck(req.params.id, req.session.userId);
  if (!deck) return res.status(404).json({ error: 'not found' });
  const cards = db.prepare(`
    SELECT dc.id as deck_card_id, dc.quantity as deck_quantity, c.*
    FROM deck_cards dc JOIN cards c ON c.id = dc.card_id
    WHERE dc.deck_id = ? ORDER BY c.player_or_character
  `).all(req.params.id);
  const cardIds = cards.map((c) => c.id);
  const images = cardIds.length
    ? db.prepare(`SELECT card_id, filename FROM card_images WHERE side = 'front' AND card_id IN (${cardIds.map(() => '?').join(',')})`).all(...cardIds)
    : [];
  const imageByCard = new Map();
  for (const img of images) if (!imageByCard.has(img.card_id)) imageByCard.set(img.card_id, img.filename);
  const cardsWithImages = cards.map((c) => ({ ...c, image: imageByCard.has(c.id) ? `/images/${imageByCard.get(c.id)}` : null }));
  res.json({ ...deck, cards: cardsWithImages });
});

router.post('/', (req, res) => {
  const { name, category = 'tcg', sport_or_game, notes } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  const info = db.prepare('INSERT INTO decks (user_id, name, category, sport_or_game, notes) VALUES (?, ?, ?, ?, ?)')
    .run(req.session.userId, name, category, sport_or_game, notes);
  logAudit({ userId: req.session.userId, action: 'create', entityType: 'deck', entityId: info.lastInsertRowid, details: name });
  res.status(201).json(db.prepare('SELECT * FROM decks WHERE id = ?').get(info.lastInsertRowid));
});

router.put('/:id', (req, res) => {
  if (!editableDeck(req, res)) return;
  const fields = ['name', 'category', 'sport_or_game', 'notes'];
  const data = {};
  for (const f of fields) if (f in req.body) data[f] = req.body[f];
  const cols = Object.keys(data);
  if (!cols.length) return res.status(400).json({ error: 'no fields' });
  db.prepare(`UPDATE decks SET ${cols.map((c) => `${c} = @${c}`).join(',')}, updated_at = datetime('now') WHERE id = @id`)
    .run({ ...data, id: req.params.id });
  res.json(db.prepare('SELECT * FROM decks WHERE id = ?').get(req.params.id));
});

router.delete('/:id', (req, res) => {
  if (!ownedDeck(req.params.id, req.session.userId)) return res.status(404).json({ error: 'not found' });
  db.prepare('DELETE FROM decks WHERE id = ?').run(req.params.id);
  dropUnusedDeckWants(req.session.userId);
  res.status(204).end();
});

router.post('/:id/cards', (req, res) => {
  if (!editableDeck(req, res)) return;
  const { card_id, quantity = 1 } = req.body;
  if (!card_id) return res.status(400).json({ error: 'card_id required' });
  const card = db.prepare('SELECT id FROM cards WHERE id = ? AND user_id = ?').get(card_id, req.session.userId);
  if (!card) return res.status(404).json({ error: 'card not found' });
  const existing = db.prepare('SELECT * FROM deck_cards WHERE deck_id = ? AND card_id = ?').get(req.params.id, card_id);
  if (existing) {
    db.prepare('UPDATE deck_cards SET quantity = quantity + ? WHERE id = ?').run(quantity, existing.id);
  } else {
    db.prepare('INSERT INTO deck_cards (deck_id, card_id, quantity) VALUES (?, ?, ?)').run(req.params.id, card_id, quantity);
  }
  db.prepare(`UPDATE decks SET updated_at = datetime('now') WHERE id = ?`).run(req.params.id);
  res.status(201).end();
});

// Set a card's quantity in the deck; 0 or less removes it.
router.patch('/:id/cards/:deckCardId', (req, res) => {
  if (!editableDeck(req, res)) return;
  const quantity = Number(req.body.quantity);
  if (!Number.isInteger(quantity)) return res.status(400).json({ error: 'quantity must be an integer' });
  const row = db.prepare('SELECT id FROM deck_cards WHERE id = ? AND deck_id = ?').get(req.params.deckCardId, req.params.id);
  if (!row) return res.status(404).json({ error: 'card not in deck' });
  if (quantity <= 0) db.prepare('DELETE FROM deck_cards WHERE id = ?').run(row.id);
  else db.prepare('UPDATE deck_cards SET quantity = ? WHERE id = ?').run(quantity, row.id);
  db.prepare(`UPDATE decks SET updated_at = datetime('now') WHERE id = ?`).run(req.params.id);
  res.status(204).end();
});

router.delete('/:id/cards/:deckCardId', (req, res) => {
  if (!editableDeck(req, res)) return;
  db.prepare('DELETE FROM deck_cards WHERE id = ? AND deck_id = ?').run(req.params.deckCardId, req.params.id);
  dropUnusedDeckWants(req.session.userId);
  res.status(204).end();
});

module.exports = router;
