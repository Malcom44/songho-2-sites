/**
 * SONGO — game.js
 * Logique cliente + communication Ajax (polling) avec le serveur
 * ---------------------------------------------------------------
 * Protocole :
 *   POST /server.php  { action, ... }  → JSON
 * Actions :
 *   create_room  → { room_id, state }
 *   join_room    → { ok, state }
 *   get_state    → { state }
 *   make_move    → { ok, state }
 */

'use strict';

/* ============================================================
   CONFIGURATION
   ============================================================ */
const API_URL      = 'server.php';   // même dossier
const POLL_MS      = 1500;            // intervalle de polling (ms)
const PITS_PER_ROW = 6;              // cases par rangée (Songo 6)
const SEEDS_INIT   = 4;              // graines initiales par case

/* ============================================================
   ÉTAT LOCAL
   ============================================================ */
let state = {
  roomId:      null,
  playerId:    null,   // 1 ou 2
  playerName:  '',
  opponentName: '',
  pollTimer:   null,
  lastVersion: -1,     // évite de re-rendre si rien n'a changé
};

/* ============================================================
   UTILITAIRES UI
   ============================================================ */
function showScreen(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  document.getElementById(id).classList.add('active');
}

function setStatus(msg, color = '') {
  const el = document.getElementById('lobby-status');
  if (el) { el.textContent = msg; el.style.color = color || ''; }
}

function setGameStatus(msg) {
  const el = document.getElementById('status-msg');
  if (el) el.textContent = msg;
}

/* ============================================================
   AJAX — appel générique
   ============================================================ */
async function api(action, payload = {}) {
  try {
    const res = await fetch(API_URL, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ action, ...payload }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    console.error('[Songo API]', err);
    return { error: err.message };
  }
}

/* ============================================================
   LOBBY — créer une partie
   ============================================================ */
async function createRoom() {
  const name = document.getElementById('player-name').value.trim();
  if (!name) { setStatus('Entrez votre nom.', '#E8734A'); return; }

  setStatus('Création de la partie…');
  const data = await api('create_room', { player_name: name });

  if (data.error) { setStatus('Erreur : ' + data.error, '#E8734A'); return; }

  state.roomId     = data.room_id;
  state.playerId   = 1;
  state.playerName = name;

  document.getElementById('display-code').textContent = data.room_id;
  document.getElementById('hud-code').textContent     = 'Salle : ' + data.room_id;

  showScreen('screen-waiting');
  startPolling();
}

/* ============================================================
   LOBBY — rejoindre une partie
   ============================================================ */
async function joinRoom() {
  const name = document.getElementById('player-name').value.trim();
  const code = document.getElementById('join-code').value.trim().toUpperCase();

  if (!name) { setStatus('Entrez votre nom.', '#E8734A'); return; }
  if (!code)  { setStatus('Entrez le code de la partie.', '#E8734A'); return; }

  setStatus('Connexion à la partie…');
  const data = await api('join_room', { room_id: code, player_name: name });

  if (data.error || !data.ok) {
    setStatus(data.error || 'Partie introuvable.', '#E8734A');
    return;
  }

  state.roomId     = code;
  state.playerId   = 2;
  state.playerName = name;

  document.getElementById('hud-code').textContent = 'Salle : ' + code;

  applyGameState(data.game_state);
  showScreen('screen-game');
  startPolling();
}

/* ============================================================
   POLLING
   ============================================================ */
function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(pollServer, POLL_MS);
  pollServer();   // premier appel immédiat
}

function stopPolling() {
  if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
}

async function pollServer() {
  if (!state.roomId) return;

  const data = await api('get_state', { room_id: state.roomId });
  if (data.error) return;

  const gs = data.game_state;
  if (!gs) return;

  // Évite de re-rendre si rien n'a changé
  if (gs.version === state.lastVersion) return;
  state.lastVersion = gs.version;

  // Transition écran attente → jeu
  if (gs.phase === 'playing' || gs.phase === 'ended') {
    const wasWaiting = document.getElementById('screen-waiting').classList.contains('active');
    if (wasWaiting) showScreen('screen-game');
  }

  applyGameState(gs);
}

/* ============================================================
   APPLICATION DE L'ÉTAT DU JEU
   ============================================================ */
function applyGameState(gs) {
  if (!gs) return;

  // Noms
  const n1 = gs.player1_name || 'Joueur 1';
  const n2 = gs.player2_name || 'Joueur 2';

  document.getElementById('name-p1').textContent = n1;
  document.getElementById('name-p2').textContent = n2;

  // Scores (greniers)
  document.getElementById('score-p1').textContent       = gs.store[0];
  document.getElementById('score-p2').textContent       = gs.store[1];
  document.getElementById('store-count-p1').textContent = gs.store[0];
  document.getElementById('store-count-p2').textContent = gs.store[1];

  // Indicateur de tour
  const isMyTurn = (gs.current_player === state.playerId);
  const turnName  = gs.current_player === 1 ? n1 : n2;
  document.getElementById('turn-indicator').textContent =
    gs.phase === 'ended' ? 'Partie terminée' :
    isMyTurn ? '🟢 Votre tour' : `⏳ Tour de ${turnName}`;

  // Rendu du plateau
  renderBoard(gs, isMyTurn);

  // Messages
  if (gs.phase === 'ended') {
    stopPolling();
    showEndScreen(gs, n1, n2);
  } else if (gs.phase === 'waiting') {
    setGameStatus('En attente du joueur 2…');
  } else {
    const lastMsg = gs.last_message || (isMyTurn ? 'C\'est votre tour !' : `Tour de ${turnName}…`);
    setGameStatus(lastMsg);
  }
}

/* ============================================================
   RENDU DU PLATEAU
   ============================================================ */
function renderBoard(gs, isMyTurn) {
  const rowP1 = document.getElementById('row-p1');
  const rowP2 = document.getElementById('row-p2');

  // pits : tableau plat [p1-case0..5, p2-case0..5]
  const pitsP1 = gs.pits.slice(0, PITS_PER_ROW);   // indices 0-5
  const pitsP2 = gs.pits.slice(PITS_PER_ROW);       // indices 6-11

  rowP1.innerHTML = '';
  rowP2.innerHTML = '';

  const canPlay = isMyTurn && gs.phase === 'playing';

  // Rangée P2 (en haut, affichée de droite à gauche pour la symétrie)
  [...pitsP2].reverse().forEach((count, revIdx) => {
    const idx = PITS_PER_ROW + (PITS_PER_ROW - 1 - revIdx);  // index réel
    const pit = makePit(idx, count, 'p2-pit', false);
    rowP2.appendChild(pit);
  });

  // Rangée P1 (en bas, de gauche à droite)
  pitsP1.forEach((count, idx) => {
    const playable = canPlay && state.playerId === 1 && count > 0;
    const pit = makePit(idx, count, 'p1-pit', playable);
    rowP1.appendChild(pit);
  });

  // Si le joueur 2 joue, ses cases deviennent ses cases P2 (en bas de son écran)
  if (state.playerId === 2) {
    rowP1.innerHTML = '';
    rowP2.innerHTML = '';

    // P1 (adversaire) en haut, inversé
    [...pitsP1].reverse().forEach((count, revIdx) => {
      const idx = PITS_PER_ROW - 1 - revIdx;
      const pit = makePit(idx, count, 'p1-pit', false);
      rowP2.appendChild(pit);
    });

    // P2 (joueur local) en bas
    pitsP2.forEach((count, relIdx) => {
      const idx = PITS_PER_ROW + relIdx;
      const playable = canPlay && state.playerId === 2 && count > 0;
      const pit = makePit(idx, count, 'p2-pit', playable);
      rowP1.appendChild(pit);
    });
  }
}

function makePit(index, count, playerClass, playable) {
  const div = document.createElement('div');
  div.className = [
    'pit',
    playerClass,
    playable  ? 'playable' : 'disabled',
    count === 0 ? 'empty' : '',
  ].join(' ');
  div.dataset.count = count;
  div.dataset.index = index;
  div.setAttribute('aria-label', `Case ${index + 1}, ${count} graine(s)`);

  // Graines visuelles (max 12 affichées)
  if (count > 0) {
    const display = document.createElement('div');
    display.className = 'seeds-display';
    const shown = Math.min(count, 12);
    for (let i = 0; i < shown; i++) {
      const seed = document.createElement('span');
      seed.className = 'seed';
      seed.style.animationDelay = `${i * 0.025}s`;
      // Varier légèrement la couleur
      const hue = 35 + Math.floor(Math.random() * 20);
      seed.style.background = `hsl(${hue}, 65%, ${50 + Math.floor(Math.random()*20)}%)`;
      display.appendChild(seed);
    }
    div.appendChild(display);
  }

  if (playable) {
    div.addEventListener('click', () => makeMove(index));
  }

  return div;
}

/* ============================================================
   FAIRE UN MOUVEMENT
   ============================================================ */
async function makeMove(pitIndex) {
  setGameStatus('Déplacement en cours…');

  // Désactiver temporairement toutes les cases
  document.querySelectorAll('.pit.playable').forEach(p => {
    p.classList.remove('playable');
    p.classList.add('disabled');
  });

  // Animation
  const clickedPit = document.querySelector(`.pit[data-index="${pitIndex}"]`);
  if (clickedPit) clickedPit.classList.add('moving');

  const data = await api('make_move', {
    room_id: state.roomId,
    player:  state.playerId,
    pit:     pitIndex,
  });

  if (data.error || !data.ok) {
    setGameStatus('Mouvement invalide : ' + (data.error || ''));
    return;
  }

  state.lastVersion = data.game_state.version;
  applyGameState(data.game_state);
}

/* ============================================================
   ÉCRAN DE FIN
   ============================================================ */
function showEndScreen(gs, n1, n2) {
  document.getElementById('end-name-p1').textContent  = n1;
  document.getElementById('end-name-p2').textContent  = n2;
  document.getElementById('end-score-p1').textContent = gs.store[0];
  document.getElementById('end-score-p2').textContent = gs.store[1];

  let title, sub;
  if (gs.store[0] === gs.store[1]) {
    title = 'Égalité !';
    sub   = 'Un match serré, rejouer ?';
  } else {
    const winner = gs.store[0] > gs.store[1] ? n1 : n2;
    title = `${winner} gagne !`;
    sub   = `avec ${Math.max(gs.store[0], gs.store[1])} graines`;
  }

  document.getElementById('end-title').textContent    = title;
  document.getElementById('end-subtitle').textContent = sub;

  showScreen('screen-end');
}

/* ============================================================
   REMISE À ZÉRO
   ============================================================ */
function resetToLobby() {
  stopPolling();
  state = {
    roomId: null, playerId: null, playerName: '',
    opponentName: '', pollTimer: null, lastVersion: -1,
  };
  document.getElementById('player-name').value = '';
  document.getElementById('join-code').value   = '';
  setStatus('');
  showScreen('screen-lobby');
}

/* ============================================================
   INIT — liaison des événements
   ============================================================ */
document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('btn-create').addEventListener('click', createRoom);
  document.getElementById('btn-join').addEventListener('click', joinRoom);
  document.getElementById('btn-restart').addEventListener('click', resetToLobby);

  document.getElementById('player-name').addEventListener('keydown', e => {
    if (e.key === 'Enter') document.getElementById('btn-create').click();
  });
  document.getElementById('join-code').addEventListener('keydown', e => {
    if (e.key === 'Enter') document.getElementById('btn-join').click();
  });
});
