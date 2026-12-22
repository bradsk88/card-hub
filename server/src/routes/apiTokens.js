const express = require('express');
const crypto = require('crypto');
const { db, logAudit } = require('../db');

const router = express.Router();

// Personal API tokens - read-only unless `can_edit_decks` or `can_edit_collection` is set - scoped to the user who created them, listed under
// Settings -> Personal API Token. Same "plain random token, revoke by deleting" model
// as public share links (share.js), since the risk profile is equivalent (a bearer
// capability token, not a password).

const FIELDS = 'id, label, token, can_edit_decks, can_edit_collection, created_at, last_used_at';
const PERMISSIONS = { can_edit_decks: 'can edit decks', can_edit_collection: 'can edit collection' };

router.get('/', (req, res) => {
  res.json(db.prepare(`SELECT ${FIELDS} FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC`).all(req.session.userId));
});

router.post('/', (req, res) => {
  const token = crypto.randomBytes(24).toString('hex');
  const info = db.prepare('INSERT INTO api_tokens (user_id, token, label, can_edit_decks, can_edit_collection) VALUES (?, ?, ?, ?, ?)')
    .run(req.session.userId, token, req.body.label || null, req.body.can_edit_decks ? 1 : 0, req.body.can_edit_collection ? 1 : 0);
  logAudit({ userId: req.session.userId, action: 'create', entityType: 'api_token', entityId: info.lastInsertRowid });
  res.status(201).json(db.prepare('SELECT * FROM api_tokens WHERE id = ?').get(info.lastInsertRowid));
});

// Turn a permission on or off for a token: { can_edit_decks: true | false } and/or { can_edit_collection: true | false }
router.patch('/:id', (req, res) => {
  const tok = db.prepare('SELECT id FROM api_tokens WHERE id = ? AND user_id = ?').get(req.params.id, req.session.userId);
  if (!tok) return res.status(404).json({ error: 'not found' });
  const changed = Object.keys(PERMISSIONS).filter((k) => k in (req.body || {}));
  for (const k of changed) db.prepare(`UPDATE api_tokens SET ${k} = ? WHERE id = ?`).run(req.body[k] ? 1 : 0, tok.id);
  logAudit({ userId: req.session.userId, action: 'update', entityType: 'api_token', entityId: tok.id,
    details: changed.map((k) => `${req.body[k] ? '' : 'not '}${PERMISSIONS[k]}`).join(', ') || 'no change' });
  res.json(db.prepare(`SELECT ${FIELDS} FROM api_tokens WHERE id = ?`).get(tok.id));
});

router.delete('/:id', (req, res) => {
  db.prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?').run(req.params.id, req.session.userId);
  logAudit({ userId: req.session.userId, action: 'delete', entityType: 'api_token', entityId: Number(req.params.id) });
  res.status(204).end();
});

module.exports = router;
