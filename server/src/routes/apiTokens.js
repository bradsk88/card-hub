const express = require('express');
const crypto = require('crypto');
const { db, logAudit } = require('../db');

const router = express.Router();

// Personal API tokens - read-only unless `can_edit_decks` is set - scoped to the user who created them, listed under
// Settings -> Personal API Token. Same "plain random token, revoke by deleting" model
// as public share links (share.js), since the risk profile is equivalent (a bearer
// capability token, not a password).

router.get('/', (req, res) => {
  res.json(db.prepare('SELECT id, label, token, can_edit_decks, created_at, last_used_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC').all(req.session.userId));
});

router.post('/', (req, res) => {
  const token = crypto.randomBytes(24).toString('hex');
  const info = db.prepare('INSERT INTO api_tokens (user_id, token, label, can_edit_decks) VALUES (?, ?, ?, ?)')
    .run(req.session.userId, token, req.body.label || null, req.body.can_edit_decks ? 1 : 0);
  logAudit({ userId: req.session.userId, action: 'create', entityType: 'api_token', entityId: info.lastInsertRowid });
  res.status(201).json(db.prepare('SELECT * FROM api_tokens WHERE id = ?').get(info.lastInsertRowid));
});

// Turn deck editing on or off for a token: { can_edit_decks: true | false }
router.patch('/:id', (req, res) => {
  const info = db.prepare('UPDATE api_tokens SET can_edit_decks = ? WHERE id = ? AND user_id = ?')
    .run(req.body.can_edit_decks ? 1 : 0, req.params.id, req.session.userId);
  if (!info.changes) return res.status(404).json({ error: 'not found' });
  logAudit({ userId: req.session.userId, action: 'update', entityType: 'api_token', entityId: Number(req.params.id),
    details: req.body.can_edit_decks ? 'can edit decks' : 'read-only' });
  res.json(db.prepare('SELECT id, label, token, can_edit_decks, created_at, last_used_at FROM api_tokens WHERE id = ?').get(req.params.id));
});

router.delete('/:id', (req, res) => {
  db.prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?').run(req.params.id, req.session.userId);
  logAudit({ userId: req.session.userId, action: 'delete', entityType: 'api_token', entityId: Number(req.params.id) });
  res.status(204).end();
});

module.exports = router;
