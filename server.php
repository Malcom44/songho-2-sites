<?php
/**
 * SONGO — server.php
 * API REST légère pour le jeu Songo multijoueur en temps réel
 * -----------------------------------------------------------
 * Stockage : fichiers JSON dans /rooms/ (un fichier par partie)
 * En production, remplacer par MySQL / Redis pour la scalabilité
 *
 * ACTIONS supportées (POST JSON) :
 *   create_room  — Créer une partie
 *   join_room    — Rejoindre une partie existante
 *   get_state    — Lire l'état courant (polling)
 *   make_move    — Jouer un coup
 */

header('Content-Type: application/json; charset=utf-8');
header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Methods: POST, OPTIONS');
header('Access-Control-Allow-Headers: Content-Type');

// Répondre aux pre-flight CORS
if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') { http_response_code(204); exit; }
if ($_SERVER['REQUEST_METHOD'] !== 'POST')    { die(json_encode(['error' => 'POST uniquement'])); }

/* ============================================================
   CONFIG
   ============================================================ */
define('ROOMS_DIR',     __DIR__ . '/rooms/');
define('PITS_PER_ROW',  6);
define('SEEDS_INIT',    4);
define('ROOM_TTL',      7200);   // 2 h avant nettoyage automatique

/* ============================================================
   LECTURE DU CORPS
   ============================================================ */
$input = json_decode(file_get_contents('php://input'), true);
if (!$input || !isset($input['action'])) {
    die(json_encode(['error' => 'Corps JSON invalide']));
}

// Créer le dossier de stockage si nécessaire
if (!is_dir(ROOMS_DIR)) { mkdir(ROOMS_DIR, 0755, true); }

/* ============================================================
   ROUTEUR
   ============================================================ */
$action = $input['action'];

switch ($action) {
    case 'create_room': handleCreateRoom($input); break;
    case 'join_room':   handleJoinRoom($input);   break;
    case 'get_state':   handleGetState($input);   break;
    case 'make_move':   handleMakeMove($input);   break;
    default:
        echo json_encode(['error' => 'Action inconnue : ' . htmlspecialchars($action)]);
}

/* ============================================================
   ACTION : CRÉER UNE PARTIE
   ============================================================ */
function handleCreateRoom(array $input): void
{
    $playerName = trim($input['player_name'] ?? 'Joueur 1');
    $playerName = mb_substr($playerName, 0, 16);

    // Générer un code unique de 6 caractères
    do {
        $roomId = strtoupper(substr(bin2hex(random_bytes(3)), 0, 6));
    } while (file_exists(ROOMS_DIR . $roomId . '.json'));

    $gs = buildInitialState($roomId, $playerName);
    saveState($roomId, $gs);
    cleanOldRooms();

    echo json_encode(['ok' => true, 'room_id' => $roomId, 'game_state' => $gs]);
}

/* ============================================================
   ACTION : REJOINDRE UNE PARTIE
   ============================================================ */
function handleJoinRoom(array $input): void
{
    $roomId     = strtoupper(trim($input['room_id'] ?? ''));
    $playerName = mb_substr(trim($input['player_name'] ?? 'Joueur 2'), 0, 16);

    $gs = loadState($roomId);
    if (!$gs) {
        echo json_encode(['ok' => false, 'error' => 'Partie introuvable']);
        return;
    }
    if ($gs['phase'] !== 'waiting') {
        echo json_encode(['ok' => false, 'error' => 'Partie déjà en cours ou terminée']);
        return;
    }

    $gs['player2_name']  = $playerName;
    $gs['phase']         = 'playing';
    $gs['current_player'] = 1;
    $gs['last_message']  = 'La partie commence ! C\'est au tour de ' . $gs['player1_name'];
    $gs['version']++;
    $gs['updated_at'] = time();

    saveState($roomId, $gs);
    echo json_encode(['ok' => true, 'game_state' => $gs]);
}

/* ============================================================
   ACTION : LIRE L'ÉTAT
   ============================================================ */
function handleGetState(array $input): void
{
    $roomId = strtoupper(trim($input['room_id'] ?? ''));
    $gs     = loadState($roomId);

    if (!$gs) {
        echo json_encode(['error' => 'Partie introuvable']);
        return;
    }

    echo json_encode(['ok' => true, 'game_state' => $gs]);
}

/* ============================================================
   ACTION : JOUER UN COUP (logique Songo/Mancala)
   ============================================================ */
function handleMakeMove(array $input): void
{
    $roomId = strtoupper(trim($input['room_id'] ?? ''));
    $player = (int)($input['player'] ?? 0);
    $pit    = (int)($input['pit']    ?? -1);

    $gs = loadState($roomId);

    // Validations
    if (!$gs)                                  { echo json_encode(['ok' => false, 'error' => 'Partie introuvable']); return; }
    if ($gs['phase'] !== 'playing')            { echo json_encode(['ok' => false, 'error' => 'La partie n\'est pas en cours']); return; }
    if ($gs['current_player'] !== $player)     { echo json_encode(['ok' => false, 'error' => 'Ce n\'est pas votre tour']); return; }

    // Vérification de la case choisie
    $playerStart = ($player === 1) ? 0 : PITS_PER_ROW;
    $playerEnd   = $playerStart + PITS_PER_ROW - 1;

    if ($pit < $playerStart || $pit > $playerEnd) {
        echo json_encode(['ok' => false, 'error' => 'Case invalide pour ce joueur']);
        return;
    }
    if ($gs['pits'][$pit] === 0) {
        echo json_encode(['ok' => false, 'error' => 'Case vide']);
        return;
    }

    // ---- Algorithme de Songo / Mancala ----
    $pits   = $gs['pits'];
    $store  = $gs['store'];   // [0] = P1, [1] = P2
    $totalPits = PITS_PER_ROW * 2;

    $seeds = $pits[$pit];
    $pits[$pit] = 0;

    $storeIdx = ($player === 1) ? PITS_PER_ROW : ($totalPits + 1);  // position logique du grenier

    $current = $pit;
    $bonus   = false;  // tour bonus si dernière graine dans son grenier

    while ($seeds > 0) {
        $current = ($current + 1) % ($totalPits + 2);

        // Position 6  = grenier J1, position 13 = grenier J2 (on utilise un index étendu)
        // Simplifié : indices 0-5 = J1, 6-11 = J2, 12 = store J1, 13 = store J2
        if ($current === 12) {
            // Grenier P1
            if ($player === 1) {
                $store[0]++;
                $seeds--;
                if ($seeds === 0) { $bonus = true; }
            } else {
                // P2 saute le grenier de P1
                $current = 13;
                $store[1]++;
                $seeds--;
                if ($seeds === 0) { $bonus = true; }
            }
        } elseif ($current === 13) {
            // Grenier P2
            if ($player === 2) {
                $store[1]++;
                $seeds--;
                if ($seeds === 0) { $bonus = true; }
            } else {
                // P1 saute le grenier de P2
                $current = ($current + 1) % ($totalPits + 2);
                $pits[$current % $totalPits]++;
                $seeds--;
            }
        } elseif ($current < $totalPits) {
            $pits[$current]++;
            $seeds--;
        } else {
            // Réinitialiser si on dépasse
            $current = 0;
            $pits[$current]++;
            $seeds--;
        }
    }

    // ---- Capture ----
    // Si la dernière graine atterrit dans une case vide du côté du joueur
    // et que la case en face a des graines → capture
    if ($current < $totalPits && $current !== 12 && $current !== 13) {
        $opponentStart = ($player === 1) ? PITS_PER_ROW : 0;
        $opponentEnd   = $opponentStart + PITS_PER_ROW - 1;
        $myStart       = ($player === 1) ? 0 : PITS_PER_ROW;
        $myEnd         = $myStart + PITS_PER_ROW - 1;

        if ($current >= $myStart && $current <= $myEnd && $pits[$current] === 1) {
            // Case en face
            $opposite = ($totalPits - 1) - $current;
            if ($opposite >= $opponentStart && $opposite <= $opponentEnd && $pits[$opposite] > 0) {
                $captured = $pits[$opposite] + $pits[$current];
                $pits[$current]  = 0;
                $pits[$opposite] = 0;
                if ($player === 1) { $store[0] += $captured; }
                else               { $store[1] += $captured; }
            }
        }
    }

    // ---- Vérifier fin de partie ----
    $p1Empty = array_sum(array_slice($pits, 0, PITS_PER_ROW)) === 0;
    $p2Empty = array_sum(array_slice($pits, PITS_PER_ROW))     === 0;

    $nextPlayer = $bonus ? $player : ($player === 1 ? 2 : 1);
    $phase      = 'playing';
    $lastMsg    = '';

    if ($p1Empty || $p2Empty) {
        // Ramasser les graines restantes
        for ($i = 0; $i < PITS_PER_ROW; $i++)               { $store[0] += $pits[$i]; $pits[$i] = 0; }
        for ($i = PITS_PER_ROW; $i < $totalPits; $i++)      { $store[1] += $pits[$i]; $pits[$i] = 0; }
        $phase   = 'ended';
        $lastMsg = 'Partie terminée !';
    } else {
        $nextName = ($nextPlayer === 1) ? $gs['player1_name'] : $gs['player2_name'];
        $lastMsg  = $bonus
            ? 'Bonus ! ' . ($player === 1 ? $gs['player1_name'] : $gs['player2_name']) . ' rejoue !'
            : 'Tour de ' . $nextName;
    }

    // Mettre à jour l'état
    $gs['pits']           = $pits;
    $gs['store']          = $store;
    $gs['current_player'] = $nextPlayer;
    $gs['phase']          = $phase;
    $gs['last_message']   = $lastMsg;
    $gs['version']++;
    $gs['updated_at'] = time();

    saveState($roomId, $gs);
    echo json_encode(['ok' => true, 'game_state' => $gs]);
}

/* ============================================================
   HELPERS — état initial
   ============================================================ */
function buildInitialState(string $roomId, string $player1Name): array
{
    $totalPits = PITS_PER_ROW * 2;
    $pits      = array_fill(0, $totalPits, SEEDS_INIT);

    return [
        'room_id'        => $roomId,
        'version'        => 0,
        'phase'          => 'waiting',          // waiting | playing | ended
        'current_player' => 1,
        'player1_name'   => $player1Name,
        'player2_name'   => null,
        'pits'           => $pits,
        'store'          => [0, 0],
        'last_message'   => 'En attente du joueur 2…',
        'created_at'     => time(),
        'updated_at'     => time(),
    ];
}

/* ============================================================
   HELPERS — I/O fichiers JSON
   ============================================================ */
function loadState(string $roomId): ?array
{
    $roomId = preg_replace('/[^A-Z0-9]/', '', strtoupper($roomId));
    if (!$roomId) return null;

    $path = ROOMS_DIR . $roomId . '.json';
    if (!file_exists($path)) return null;

    $data = json_decode(file_get_contents($path), true);
    return is_array($data) ? $data : null;
}

function saveState(string $roomId, array $gs): void
{
    $roomId = preg_replace('/[^A-Z0-9]/', '', strtoupper($roomId));
    $path   = ROOMS_DIR . $roomId . '.json';
    file_put_contents($path, json_encode($gs, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE), LOCK_EX);
}

/* ============================================================
   NETTOYAGE — supprimer les vieilles parties
   ============================================================ */
function cleanOldRooms(): void
{
    // N'exécuter que 5 % du temps pour ne pas ralentir chaque requête
    if (mt_rand(1, 20) !== 1) return;

    $limit = time() - ROOM_TTL;
    foreach (glob(ROOMS_DIR . '*.json') as $file) {
        if (filemtime($file) < $limit) { @unlink($file); }
    }
}
