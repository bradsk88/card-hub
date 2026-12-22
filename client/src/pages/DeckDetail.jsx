import React, { useEffect, useState } from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import ImageLightbox from '../components/ImageLightbox.jsx';
import { api } from '../api.js';
import { useLanguage } from '../i18n.jsx';

export default function DeckDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { t } = useLanguage();
  const [deck, setDeck] = useState(null);
  const [allCards, setAllCards] = useState([]);
  const [addCardId, setAddCardId] = useState('');
  const [lightbox, setLightbox] = useState(null);
  const [lightboxRelated, setLightboxRelated] = useState([]);

  function load() {
    api.getDeck(id).then(setDeck);
    api.listCards({ limit: 1000 }).then((r) => setAllCards(r.rows));
  }
  useEffect(load, [id]);

  async function handleAdd(e) {
    e.preventDefault();
    if (!addCardId) return;
    await api.addCardToDeck(id, Number(addCardId), 1);
    setAddCardId('');
    load();
  }

  async function handleQuantity(e, c, quantity) {
    e.stopPropagation();   // the grid thumb behind the button opens the lightbox
    await api.setDeckCardQuantity(id, c.deck_card_id, quantity);
    load();
  }

  async function handleRemove(deckCardId) {
    await api.removeCardFromDeck(id, deckCardId);
    load();
  }

  async function openLightbox(card) {
    const related = await api.similarCards(card.id).catch(() => []);
    setLightboxRelated(related);
    setLightbox({
      src: card.image,
      alt: card.player_or_character || card.set_name,
      cardId: card.id,
      pokeBack: /Pokemon/i.test(card.sport_or_game || ''),
      images: card.images || [],
    });
  }

  if (!deck) return <p>{t('loading')}</p>;

  const totalCards = deck.cards.reduce((sum, c) => sum + (c.deck_quantity || 0), 0);
  const totalValue = deck.cards.reduce((sum, c) => sum + (Number(c.current_value) || 0) * (c.deck_quantity || 0), 0);
  const byCategory = {};
  for (const c of deck.cards) {
    byCategory[c.category] = (byCategory[c.category] || 0) + (c.deck_quantity || 0);
  }

  const cardsWithImage = deck.cards.filter((c) => c.image);
  // Copies in hand: owned or listed (not yet sold); wanted/sold/archived count as none
  const ownedCopies = (c) => (['owned', 'listed'].includes(c.status) ? c.quantity || 0 : 0);
  const overOwned = deck.cards.filter((c) => c.deck_quantity > ownedCopies(c));
  const readOnly = !!deck.published_from;   // a copy of a deck edited in another app (the deck tester)

  return (
    <div>
      <div className="page-header">
        <h1>{deck.name}</h1>
        <Link className="btn" to="/decks">{t('decks_all')}</Link>
      </div>
      <p className="hint-text">{deck.category} {deck.sport_or_game ? `· ${deck.sport_or_game}` : ''}</p>
      {readOnly && <p className="hint-text">{t('deck_published_from')} {deck.published_from}</p>}

      <section className="panel">
        <h2>{t('deck_summary_title')}</h2>
        <div className="stat-grid">
          <div className="stat-card">
            <div className="stat-label">{t('deck_summary_total_cards')}</div>
            <div className="stat-value">{totalCards}</div>
          </div>
          <div className="stat-card">
            <div className="stat-label">{t('deck_summary_total_value')}</div>
            <div className="stat-value">${totalValue.toFixed(2)}</div>
          </div>
        </div>
        {overOwned.length > 0 && (
          <p className="deck-warning">
            ⚠ {t('deck_over_owned')} {overOwned.map((c) => `${c.player_or_character || c.set_name} (${c.deck_quantity}/${ownedCopies(c)})`).join(', ')}
          </p>
        )}
        {Object.keys(byCategory).length > 0 && (
          <p className="hint-text" style={{ marginTop: '0.5rem' }}>
            {t('deck_summary_by_category')}: {Object.entries(byCategory).map(([cat, n]) => `${cat} (${n})`).join(', ')}
          </p>
        )}
      </section>

      {cardsWithImage.length > 0 && (
        <section className="panel deck-visual">
          <h2>Deck Visual</h2>
          <div className="deck-card-grid">
            {cardsWithImage.map((c) => (
              <div key={c.deck_card_id} className={`deck-card-thumb${c.deck_quantity > ownedCopies(c) ? ' over-owned' : ''}`} onClick={() => openLightbox(c)}>
                {c.image && <img src={c.image} alt={c.player_or_character || c.set_name} loading="lazy" />}
                {c.deck_quantity > 1 && <span className="deck-card-qty">×{c.deck_quantity}</span>}
                {c.deck_quantity > ownedCopies(c) && <span className="deck-card-short">{t('deck_own')} {ownedCopies(c)}</span>}
                {!readOnly && <div className="deck-card-stepper">
                  <button className="btn small" title="−1" onClick={(e) => handleQuantity(e, c, c.deck_quantity - 1)}>−</button>
                  <button className="btn small" title="+1" onClick={(e) => handleQuantity(e, c, c.deck_quantity + 1)}>+</button>
                </div>}
              </div>
            ))}
          </div>
        </section>
      )}

      {!readOnly && <section className="panel">
        <h2>{t('decks_add_a_card')}</h2>
        <form className="filter-bar" onSubmit={handleAdd}>
          <select value={addCardId} onChange={(e) => setAddCardId(e.target.value)}>
            <option value="">{t('decks_select_from_collection')}</option>
            {allCards.map((c) => (
              <option key={c.id} value={c.id}>{c.player_or_character || c.set_name} ({c.year}) x{c.quantity}</option>
            ))}
          </select>
          <button className="btn primary" type="submit">{t('btn_add')}</button>
        </form>
      </section>}

      <table className="data-table">
        <thead><tr><th>{t('collection_col_player')}</th><th>{t('collection_col_set')}</th><th>{t('collection_col_year')}</th><th>{t('decks_qty_in_deck')}</th><th>{t('collection_col_value')}</th><th></th></tr></thead>
        <tbody>
          {deck.cards.map((c) => (
            <tr key={c.deck_card_id}>
              <td><Link to={`/collection/${c.id}`}>{c.player_or_character || c.set_name}</Link></td>
              <td>{c.set_name}</td>
              <td>{c.year}</td>
              <td className="qty-stepper">
                {!readOnly && <button className="btn small" onClick={(e) => handleQuantity(e, c, c.deck_quantity - 1)}>−</button>}
                <span>{c.deck_quantity}</span>
                {c.deck_quantity > ownedCopies(c) && <span className="deck-card-short inline">{t('deck_own')} {ownedCopies(c)}</span>}
                {!readOnly && <button className="btn small" onClick={(e) => handleQuantity(e, c, c.deck_quantity + 1)}>+</button>}
              </td>
              <td>{c.current_value != null ? `$${Number(c.current_value).toFixed(2)}` : ''}</td>
              <td>{!readOnly && <button className="btn small danger" onClick={() => handleRemove(c.deck_card_id)}>{t('btn_remove')}</button>}</td>
            </tr>
          ))}
          {deck.cards.length === 0 && <tr><td colSpan={6} style={{ textAlign: 'center', padding: '2rem' }}>{t('decks_none_in_deck')}</td></tr>}
        </tbody>
      </table>

      {lightbox && (
        <ImageLightbox
          src={lightbox.src}
          alt={lightbox.alt}
          images={lightbox.images}
          onClose={() => setLightbox(null)}
          cardId={lightbox.cardId}
          related={lightboxRelated}
          pokeBack={lightbox.pokeBack}
          onNavigate={(cid) => { setLightbox(null); navigate(`/collection/${cid}`); }}
        />
      )}
    </div>
  );
}
