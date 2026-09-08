// MAEXCHEN – Deno-Server: statische Dateien + WebSocket + Rundenlogik.
// Keine Abhaengigkeiten, kein Build-Schritt. `deno task dev` oder direkt:
//   deno run --allow-net --allow-read --allow-env --allow-sys server.js
//
// Aufbau und Raumverwaltung sind absichtlich Zeile fuer Zeile wie in „Ich hab
// noch nie" – Raum, Host, Bereit, Karenzzeit, Bremse. Eigen ist nur alles ab
// „Spielablauf".

import { istMaexchen, moeglicheAnsagen, nenne, rang, wuerfeln } from "./wuerfel.js";
import {
  absender,
  darfRaumOeffnen,
  darfVerbinden,
  raumVermerkt,
  verbindungAuf,
  verbindungZu,
} from "./bremse.js";

const PORT = Number(Deno.env.get("PORT") ?? 8075);
const HOST = Deno.env.get("HOST") ?? "0.0.0.0";

const PUBLIC = new URL("./public/", import.meta.url);

// ---------------------------------------------------------------------------
// Spielkonstanten
// ---------------------------------------------------------------------------

// Wie bei „Ich hab noch nie": alle sitzen um einen Tisch, niemand vor einer
// Spielflaeche. Zu acht dauert eine Umdrehung schon spuerbar – mehr nicht.
/**
 * Fristen aus der Umgebung, sonst die Vorgabe. Die Variablen sind nicht für den
 * Betrieb da, sondern damit `werkzeug/lobbyprobe.mjs` einen Fall in Sekunden
 * statt in Minuten prüfen kann.
 */
function frist(name, vorgabe) {
  try {
    const n = Number(Deno.env.get(name));
    if (Number.isFinite(n) && n >= 200) return n;
  } catch { /* ohne --allow-env: dann eben die Vorgabe */ }
  return vorgabe;
}

const MAX_PLAYERS = 8;
const MIN_PLAYERS = 2;

// Wie lange jemand weg sein darf.
//
// Wer sein Handy weglegt, den Bildschirm sperrt oder zwischendurch etwas
// anderes macht, ist die Regel und nicht die Ausnahme – und jedes Mal, wenn so
// jemand als *neuer* Spieler zurückkam, spann der ganze Tisch: der Platz war
// weg, das Hostzeichen woanders, die Runde durcheinander. Deshalb bleibt der
// Platz reserviert, und zwar so lange, dass eine Zigarette, ein Anruf oder ein
// leerer Akku ihn nicht kostet.
//
// Endgültig geht nur, wer selbst auf „Verlassen" tippt. Gleiche Werte wie in
// `gemeinsam/raum.js`; die Umgebungsvariablen sind nur für `lobbyprobe.mjs` da.
const ROOM_IDLE_MS = frist("RAUM_MS", 30 * 60_000);   // leerer Raum
const SEAT_GRACE_MS = frist("SITZ_MS", 20 * 60_000);  // Platz in der Runde
const LOBBY_GRACE_MS = frist("LOBBY_MS", 5 * 60_000); // Platz im Warteraum
// Das Hostzeichen ist die eine Ausnahme: es muss wandern, sonst kann niemand
// mehr starten. Aber nicht sofort – eine Dreiviertelminute lang wartet der
// Tisch lieber, als dass das Zeichen bei jedem gesperrten Bildschirm springt.
const HOST_GRACE_MS = frist("HOST_MS", 45_000);

const LEBEN_OPTIONEN = [3, 5, 7];

// ---------------------------------------------------------------------------
// Raeume
// ---------------------------------------------------------------------------

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const rooms = new Map();

const browsing = new Set();

function newCode() {
  for (let i = 0; i < 500; i++) {
    let c = "";
    for (let k = 0; k < 4; k++) {
      c += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    }
    if (!rooms.has(c)) return c;
  }
  return "R" + Date.now().toString(36).slice(-3).toUpperCase();
}

const token = () => crypto.randomUUID();

/** Einmal anlegen, nicht bei jedem Namen neu - das Ding ist teuer. */
const ZEICHEN = new Intl.Segmenter("de", { granularity: "grapheme" });

function cleanName(raw) {
  const s = String(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  // Nach *Zeichen* kuerzen, nicht nach Code-Einheiten. `s.slice(0, 12)` zaehlt
  // UTF-16-Einheiten, und ein Emoji besteht aus zweien: abgeschnitten wurde
  // mitten im Zeichen, und im Raum stand ein Ersatzzeichen. Zweite Grenze bei
  // 48 Code-Einheiten gegen gestapelte Kombinationszeichen - abgebrochen wird
  // zwischen zwei Zeichen, nie mittendrin. Gleiche Fassung wie in raum.js.
  let kurz = "";
  for (const z of [...ZEICHEN.segment(s)].slice(0, 12)) {
    if (kurz.length + z.segment.length > 48) break;
    kurz += z.segment;
  }
  return kurz || "Spieler";
}

function createRoom(isPublic) {
  const room = {
    code: newCode(),
    isPublic: !!isPublic,
    phase: "lobby",
    hostId: null,
    players: new Map(),
    settings: { leben: 3, doppelStrafe: true },
    reihenfolge: [],   // Sitzordnung, festgelegt beim Start
    rundeNr: 0,
    zug: null,
    letzterWurf: null, // der Wurf hinter der aktuell liegenden Ansage
    naechsterPlatz: 0,
    timers: new Set(),
    idleTimer: null,
    hostTimer: null,
    lastActivity: Date.now(),
  };
  rooms.set(room.code, room);
  return room;
}

function scheduleIdleClose(room) {
  if (room.idleTimer) clearTimeout(room.idleTimer);
  room.idleTimer = setTimeout(() => {
    if (room.players.size === 0) destroyRoom(room);
  }, ROOM_IDLE_MS);
}

function cancelIdleClose(room) {
  if (room.idleTimer) { clearTimeout(room.idleTimer); room.idleTimer = null; }
}

function clearTimers(room) {
  for (const id of room.timers) clearTimeout(id);
  room.timers.clear();
}

function destroyRoom(room) {
  clearTimers(room);
  cancelIdleClose(room);
  cancelHostWacht(room);
  for (const p of room.players.values()) {
    if (p.dropTimer) clearTimeout(p.dropTimer);
  }
  rooms.delete(room.code);
  pushRoomList();
}

function cancelHostWacht(room) {
  if (room.hostTimer) { clearTimeout(room.hostTimer); room.hostTimer = null; }
}

/**
 * Der Host ist weg, hat aber noch einen Platz. Sein Zeichen wandert erst nach
 * `HOST_GRACE_MS` weiter – vorher gilt er als jemand, der kurz aufs Klo ist.
 * Ist er vorher zurück, hat der Tisch nichts gemerkt.
 *
 * Ohne diese Uhr sprang das Zeichen bei jedem gesperrten Bildschirm, und wer
 * zurückkam, fand seine Runde in fremder Hand.
 */
function hostWacht(room) {
  if (room.hostTimer) return;
  room.hostTimer = setTimeout(() => {
    room.hostTimer = null;
    if (room.players.get(room.hostId)?.connected) return;
    const naechster = anwesende(room)[0];
    // Niemand da, der übernehmen könnte: das Zeichen bleibt liegen, wo es ist.
    // Der Nächste, der hereinkommt, startet die Uhr erneut.
    if (!naechster) return;
    room.hostId = naechster.id;
    pushState(room);
    pushRoomList();
  }, HOST_GRACE_MS);
}

/**
 * Der Host ist immer jemand, der auch da ist – aber nicht sofort. Solange sein
 * Platz steht, behält ein nur abwesender Host sein Zeichen; erst die Uhr oben
 * gibt es weiter.
 */
function ensureHost(room) {
  const current = room.players.get(room.hostId);
  if (current?.connected) { cancelHostWacht(room); return; }
  if (current) { hostWacht(room); return; }
  const all = [...room.players.values()];
  const next = all.find((p) => p.connected) ?? all[0];
  room.hostId = next ? next.id : null;
  cancelHostWacht(room);
}

const anwesende = (room) => [...room.players.values()].filter((p) => p.connected);

/**
 * Wer noch Leben hat. Bewusst **ohne** Verbindungspruefung: sonst beendet ein
 * Netzwackler zu zweit die ganze Partie. Dass der Tisch nicht auf jemanden
 * wartet, der nicht antworten kann, loest `naechster()` – der ueberspringt
 * Abwesende, solange es eine Alternative gibt.
 */
const lebende = (room) =>
  room.reihenfolge
    .map((id) => room.players.get(id))
    .filter((p) => p && p.leben > 0);

// ---------------------------------------------------------------------------
// Senden
// ---------------------------------------------------------------------------

function send(player, msg) {
  const ws = player.ws;
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(msg));
    } catch { /* Verbindung stirbt gleich sowieso */ }
  }
}

function raw(ws, msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(msg));
    } catch { /* egal */ }
  }
}

function broadcast(room, msg) {
  for (const p of room.players.values()) send(p, msg);
}

function publicPlayers(room) {
  return [...room.players.values()].map((p) => ({
    id: p.id,
    name: p.name,
    leben: p.leben,
    platz: p.platz,
    ready: p.ready,
    connected: p.connected,
    host: p.id === room.hostId,
  }));
}

function roomState(room) {
  return {
    t: "room",
    code: room.code,
    isPublic: room.isPublic,
    phase: room.phase,
    hostId: room.hostId,
    settings: room.settings,
    players: publicPlayers(room),
    reihenfolge: room.reihenfolge,
    rundeNr: room.rundeNr,
    maxPlayers: MAX_PLAYERS,
  };
}

function pushState(room) {
  broadcast(room, roomState(room));
  if (room.isPublic) pushRoomList();
}

function roomList() {
  return [...rooms.values()]
    .map((r) => ({ room: r, count: anwesende(r).length }))
    .filter(({ room, count }) =>
      room.isPublic && room.phase === "lobby" &&
      count > 0 && room.players.size < MAX_PLAYERS
    )
    .map(({ room, count }) => ({
      code: room.code,
      host: room.players.get(room.hostId)?.name ?? "?",
      count,
      max: MAX_PLAYERS,
      leben: room.settings.leben,
    }))
    .sort((a, b) => b.count - a.count);
}

function pushRoomList() {
  const msg = { t: "rooms", rooms: roomList() };
  for (const ws of browsing) raw(ws, msg);
}

// ---------------------------------------------------------------------------
// Spielablauf
// ---------------------------------------------------------------------------

/**
 * Der Naechste im Uhrzeigersinn, ausgehend von `id` (ausschliesslich).
 *
 * Abwesende werden uebersprungen, solange noch jemand da ist – ein haengender
 * Handybildschirm soll den Tisch nicht anhalten. Ist *niemand* mehr verbunden,
 * faellt die Wahl trotzdem auf den naechsten Lebenden: der Zug muss irgendwo
 * liegen, und die Karenzzeit raeumt gleich ohnehin auf.
 */
function naechster(room, id) {
  const drin = new Set(lebende(room).map((p) => p.id));
  if (!drin.size) return null;
  const i = room.reihenfolge.indexOf(id);
  // `id` sitzt nicht mehr am Tisch (Platz freigegeben) – dann gibt es keine
  // Position, ab der man weiterzaehlen koennte.
  if (i < 0) return [...drin][0];
  const ring = [];
  for (let k = 1; k <= room.reihenfolge.length; k++) {
    const kandidat = room.reihenfolge[(i + k) % room.reihenfolge.length];
    if (drin.has(kandidat)) ring.push(kandidat);
  }
  if (!ring.length) return [...drin][0];
  return ring.find((x) => room.players.get(x)?.connected) ?? ring[0];
}

function startGame(room) {
  clearTimers(room);
  room.phase = "playing";
  room.rundeNr = 0;
  room.naechsterPlatz = 0;
  // Sitzordnung ist die Beitrittsreihenfolge und liegt fuer die ganze Partie
  // fest. Wuerde sie sich mit jedem Ausscheiden neu bilden, waere „links von
  // dir" nach zwei Runden etwas anderes.
  room.reihenfolge = anwesende(room).map((p) => p.id);
  for (const p of room.players.values()) {
    p.leben = room.reihenfolge.includes(p.id) ? room.settings.leben : 0;
    p.platz = null;
    p.ertappt = 0;
    p.entlarvt = 0;
    p.ready = false;
  }
  pushState(room);
  neueRunde(room, room.reihenfolge[0]);
  pushRoomList();
}

/** Neue Runde: der Becher ist leer, es liegt keine Ansage. */
function neueRunde(room, starterId) {
  clearTimers(room);
  const leben = lebende(room);
  if (leben.length <= 1) return finishGame(room);

  const start = leben.some((p) => p.id === starterId)
    ? starterId
    : naechster(room, starterId) ?? leben[0].id;

  room.rundeNr++;
  room.letzterWurf = null;
  room.zug = {
    amZugId: start,
    vorherId: null,
    ansage: null,
    wurf: null,
    schritt: "wuerfeln",
    aufdeckung: null,
  };
  pushZug(room);
}

/**
 * Der Zugzustand geht an jeden einzeln – der eigene Wurf ist geheim, und genau
 * daran haengt das ganze Spiel. Er verlaesst den Server nur an die Person, die
 * gerade den Becher hat, und beim Aufdecken an alle.
 */
function pushZug(room) {
  const z = room.zug;
  if (!z) return;
  const amZug = room.players.get(z.amZugId);
  const vorher = z.vorherId ? room.players.get(z.vorherId) : null;

  // Nach einer Ansage von „Maexchen" gibt es nichts mehr zu ueberbieten – der
  // Naechste kann nur noch aufdecken. Das ist keine Sonderregel, sondern faellt
  // aus der Rangfolge heraus.
  const kannGlauben = z.ansage == null || moeglicheAnsagen(z.ansage).length > 0;

  for (const p of room.players.values()) {
    const meiner = p.id === z.amZugId;
    send(p, {
      t: "zug",
      runde: room.rundeNr,
      amZugId: z.amZugId,
      amZugName: amZug?.name ?? "?",
      amZugDa: !!amZug?.connected,
      vorherId: z.vorherId,
      vorherName: vorher?.name ?? null,
      ansage: z.ansage,
      ansageText: z.ansage != null ? nenne(z.ansage) : null,
      schritt: z.schritt,
      kannGlauben,
      // Nur fuer die Person am Zug, und nur wenn sie schon geschuettelt hat.
      meinWurf: meiner && z.wurf ? z.wurf : null,
      // Fertig aufbereitet, inklusive „deckt dein Wurf das noch?". Der Client
      // bekommt damit nie die Rangfolge zu sehen und kann sie auch nicht falsch
      // nachbauen – sie steht an genau einer Stelle, in wuerfel.js.
      moeglich: meiner && z.schritt === "ansagen"
        ? moeglicheAnsagen(z.ansage).map((w) => ({
          w,
          text: nenne(w),
          gedeckt: z.wurf ? rang(z.wurf.wert) >= rang(w) : false,
        }))
        : null,
      aufdeckung: z.aufdeckung,
    });
  }
}

/** Der Becher wird geschuettelt. Nur die Person am Zug sieht das Ergebnis. */
function schuetteln(room, player) {
  const z = room.zug;
  if (!z || z.schritt !== "wuerfeln" || z.amZugId !== player.id) return;
  z.wurf = wuerfeln();
  z.schritt = "ansagen";
  pushZug(room);
}

function ansagen(room, player, wertAnsage) {
  const z = room.zug;
  if (!z || z.schritt !== "ansagen" || z.amZugId !== player.id) return;
  if (!moeglicheAnsagen(z.ansage).includes(wertAnsage)) return;

  // Der Wurf wandert in den Raum: aufgedeckt wird er erst von der naechsten
  // Person, und bis dahin darf der Wuerfelnde ihn nicht mehr aendern koennen.
  room.letzterWurf = z.wurf;
  z.ansage = wertAnsage;
  z.vorherId = player.id;
  z.wurf = null;

  const nx = naechster(room, player.id);
  if (!nx || nx === player.id) return finishGame(room);
  z.amZugId = nx;
  z.schritt = "zweifeln";
  pushZug(room);
}

/** Glauben heisst: selbst schuetteln und hoeher ansagen muessen. */
function glauben(room, player) {
  const z = room.zug;
  if (!z || z.schritt !== "zweifeln" || z.amZugId !== player.id) return;
  if (!moeglicheAnsagen(z.ansage).length) return; // Maexchen laesst sich nicht ueberbieten
  z.schritt = "wuerfeln";
  pushZug(room);
}

function aufdecken(room, player) {
  const z = room.zug;
  if (!z || z.schritt !== "zweifeln" || z.amZugId !== player.id) return;
  const wurf = room.letzterWurf;
  const ansager = room.players.get(z.vorherId);
  if (!wurf || !ansager) return;

  // Gedeckt ist die Ansage, wenn der Wurf mindestens so hoch ist. Wer tiefer
  // ansagt, als er gewuerfelt hat, hat nicht gelogen – nur schlecht gespielt.
  const gedeckt = rang(wurf.wert) >= rang(z.ansage);
  const verlierer = gedeckt ? player : ansager;

  // Wer ein echtes Maexchen anzweifelt, zahlt doppelt. Das ist der Grund, warum
  // sich die 21 ueberhaupt ansagen laesst, ohne dass es jeder sofort prueft.
  const strafe = (gedeckt && istMaexchen(z.ansage) && room.settings.doppelStrafe) ? 2 : 1;

  verlierer.leben = Math.max(0, verlierer.leben - strafe);
  // Zwei getrennte Zaehler, sonst steht am Ende eine Zahl da, die beides meint:
  // `ertappt` ist die eigene Luege, die aufgeflogen ist, `entlarvt` die fremde,
  // die man aufgedeckt hat. Ein danebengegangener Zweifel zaehlt bei keinem von
  // beiden – er kostet schon ein Leben.
  if (!gedeckt) {
    ansager.ertappt++;
    player.entlarvt++;
  }

  z.aufdeckung = {
    wurf,
    ansage: z.ansage,
    ansageText: nenne(z.ansage),
    wurfText: nenne(wurf.wert),
    gedeckt,
    ansagerId: ansager.id,
    ansagerName: ansager.name,
    zweiflerId: player.id,
    zweiflerName: player.name,
    verliererId: verlierer.id,
    verliererName: verlierer.name,
    strafe,
    restLeben: verlierer.leben,
    raus: verlierer.leben === 0,
  };
  z.schritt = "aufdeckung";

  if (verlierer.leben === 0) vergebePlatz(room, verlierer);

  pushZug(room);
  pushState(room);
}

/**
 * Platzierung beim Ausscheiden. Wer als Erster rausfliegt, wird Letzter –
 * deshalb zaehlt der Zaehler von hinten.
 */
function vergebePlatz(room, player) {
  if (player.platz != null) return;
  const nochDrin = room.reihenfolge
    .map((id) => room.players.get(id))
    .filter((p) => p && p.leben > 0).length;
  player.platz = nochDrin + 1;
}

/** „Weiter" nach der Aufdeckung. Der Verlierer faengt die naechste Runde an. */
function weiter(room) {
  const z = room.zug;
  if (!z || z.schritt !== "aufdeckung") return;
  const verliererId = z.aufdeckung?.verliererId ?? z.amZugId;
  if (lebende(room).length <= 1) return finishGame(room);
  neueRunde(room, verliererId);
}

/**
 * Zug weitergeben, ohne dass jemand ein Leben verliert – fuer den Fall, dass
 * die Person am Zug weg ist oder nicht kann. Die liegende Ansage bleibt stehen,
 * der Naechste erbt also die Entscheidung.
 */
function ueberspringen(room) {
  const z = room.zug;
  if (!z || z.schritt === "aufdeckung") return;
  const nx = naechster(room, z.amZugId);
  if (!nx || nx === z.amZugId) {
    if (lebende(room).length <= 1) return finishGame(room);
    return;
  }
  z.amZugId = nx;
  z.wurf = null;
  // Ohne liegende Ansage faengt der Naechste schlicht neu an zu schuetteln.
  z.schritt = z.ansage == null ? "wuerfeln" : "zweifeln";
  pushZug(room);
}

function finishGame(room) {
  clearTimers(room);
  room.phase = "final";
  room.zug = null;
  room.letzterWurf = null;

  // Wer die Partie ueberlebt hat, bekommt jetzt seinen Platz – von oben.
  const uebrig = room.reihenfolge
    .map((id) => room.players.get(id))
    .filter((p) => p && p.leben > 0)
    .sort((a, b) => b.leben - a.leben);
  uebrig.forEach((p, i) => { if (p.platz == null) p.platz = i + 1; });

  const tabelle = room.reihenfolge
    .map((id) => room.players.get(id))
    .filter(Boolean)
    .map((p) => ({
      id: p.id,
      name: p.name,
      leben: p.leben,
      platz: p.platz ?? 99,
      ertappt: p.ertappt,
      entlarvt: p.entlarvt,
    }))
    .sort((a, b) => a.platz - b.platz);

  for (const p of room.players.values()) p.ready = false;
  broadcast(room, { t: "final", tabelle, runden: room.rundeNr });
  pushState(room);
  pushRoomList();
}

function backToLobby(room) {
  clearTimers(room);
  room.phase = "lobby";
  room.zug = null;
  room.letzterWurf = null;
  room.rundeNr = 0;
  room.reihenfolge = [];
  for (const p of room.players.values()) {
    p.ready = false;
    p.leben = 0;
    p.platz = null;
    p.ertappt = 0;
    p.entlarvt = 0;
  }
  pushState(room);
}

// ---------------------------------------------------------------------------
// Nachrichten
// ---------------------------------------------------------------------------

function attach(ws, room, player) {
  browsing.delete(ws);
  cancelIdleClose(room);
  if (player.dropTimer) { clearTimeout(player.dropTimer); player.dropTimer = null; }
  ws._room = room;
  ws._player = player;
  player.ws = ws;
  player.connected = true;
  player.lastSeen = Date.now();
  ensureHost(room);
  send(player, {
    t: "joined",
    you: player.id,
    token: player.token,
    code: room.code,
  });
  send(player, roomState(room));
  if (room.phase === "playing" && room.zug) pushZug(room);
}

function makePlayer(name, ready) {
  return {
    id: token(),
    token: token(),
    name: cleanName(name),
    ws: null,
    dropTimer: null,
    leben: 0,
    platz: null,
    ertappt: 0,
    entlarvt: 0,
    ready,
    connected: true,
    lastSeen: Date.now(),
  };
}

function handle(ws, msg) {
  const room = ws._room;
  const player = ws._player;

  if (msg.t === "ping") {
    raw(ws, { t: "pong", c: msg.c, s: Date.now() });
    return;
  }

  if (msg.t === "browse") {
    if (!ws._room) {
      browsing.add(ws);
      raw(ws, { t: "rooms", rooms: roomList() });
    }
    return;
  }

  if (msg.t === "create") {
    if (room) return;
    if (!darfRaumOeffnen(ws._ip)) {
      return raw(ws, { t: "error", msg: "Zu viele Räume in kurzer Zeit. Warte kurz." });
    }
    raumVermerkt(ws._ip);
    const r = createRoom(msg.isPublic);
    const p = makePlayer(msg.name, true);
    r.hostId = p.id;
    r.players.set(p.id, p);
    attach(ws, r, p);
    pushState(r);
    pushRoomList();
    return;
  }

  if (msg.t === "join") {
    if (room) return;
    const r = rooms.get(String(msg.code ?? "").toUpperCase().trim());
    if (!r) return raw(ws, { t: "error", msg: "Diesen Raum gibt es nicht" });

    if (msg.token) {
      const back = [...r.players.values()].find((p) => p.token === msg.token);
      if (back) {
        if (back.ws && back.ws !== ws && back.ws.readyState === WebSocket.OPEN) {
          try { back.ws.close(4001, "woanders geöffnet"); } catch { /* egal */ }
        }
        attach(ws, r, back);
        pushState(r);
        return;
      }
    }

    if (r.players.size >= MAX_PLAYERS) {
      return raw(ws, { t: "error", msg: `Der Raum ist voll (${MAX_PLAYERS} Spieler)` });
    }
    if (r.phase !== "lobby") {
      return raw(ws, { t: "error", msg: "Die Runde läuft schon" });
    }
    const p = makePlayer(msg.name, false);
    r.players.set(p.id, p);
    attach(ws, r, p);
    pushState(r);
    return;
  }

  if (!room || !player) return;
  room.lastActivity = Date.now();

  switch (msg.t) {
    case "name":
      player.name = cleanName(msg.name);
      pushState(room);
      if (room.zug) pushZug(room);
      break;

    case "ready":
      player.ready = !!msg.value;
      pushState(room);
      break;

    case "settings": {
      if (player.id !== room.hostId || room.phase !== "lobby") break;
      if (LEBEN_OPTIONEN.includes(msg.leben)) room.settings.leben = msg.leben;
      if (typeof msg.doppelStrafe === "boolean") room.settings.doppelStrafe = msg.doppelStrafe;
      if (typeof msg.isPublic === "boolean") room.isPublic = msg.isPublic;
      pushState(room);
      pushRoomList();
      break;
    }

    case "start": {
      if (player.id !== room.hostId || room.phase !== "lobby") break;
      const da = anwesende(room);
      if (da.length < MIN_PLAYERS) break;
      if (!da.every((p) => p.ready || p.id === room.hostId)) break;
      startGame(room);
      break;
    }

    case "schuetteln":
      schuetteln(room, player);
      break;

    case "ansage": {
      if (typeof msg.wert !== "number") break;
      ansagen(room, player, msg.wert);
      break;
    }

    case "glauben":
      glauben(room, player);
      break;

    case "aufdecken":
      aufdecken(room, player);
      break;

    case "weiter": {
      const z = room.zug;
      if (!z || z.schritt !== "aufdeckung") break;
      // Nach der Aufdeckung schauen alle auf dasselbe Bild – weiter darf, wen
      // es angeht, plus der Host als Notausgang.
      const beteiligt = player.id === z.aufdeckung?.zweiflerId ||
        player.id === z.aufdeckung?.ansagerId;
      if (!beteiligt && player.id !== room.hostId) break;
      weiter(room);
      break;
    }

    case "ueberspringen": {
      const z = room.zug;
      if (!z) break;
      // Sich selbst ueberspringen darf jeder, fremde nur der Host – und der
      // auch nur, wenn die Person am Zug gar nicht da ist.
      const amZug = room.players.get(z.amZugId);
      const darf = player.id === z.amZugId ||
        (player.id === room.hostId && !amZug?.connected);
      if (!darf) break;
      ueberspringen(room);
      break;
    }

    case "ende":
      if (player.id !== room.hostId || room.phase !== "playing") break;
      finishGame(room);
      break;

    case "again":
      if (player.id !== room.hostId || room.phase !== "final") break;
      backToLobby(room);
      break;

    case "leave":
      dropPlayer(ws, { immediate: true });
      break;
  }
}

function dropPlayer(ws, { immediate = false } = {}) {
  const room = ws._room;
  const player = ws._player;
  browsing.delete(ws);
  if (!room || !player) return;
  ws._room = null;
  ws._player = null;

  player.connected = false;
  player.ws = null;
  // `ready` bleibt stehen, solange der Platz steht: wer im Warteraum kurz das
  // Netz verliert, hat sich deshalb nicht anders entschieden – musste aber
  // früher nach der Rückkehr noch einmal auf „Bereit" tippen, und bis dahin
  // war der Startknopf des Hosts gesperrt.
  if (immediate) player.ready = false;

  // Endgültig geht nur, wer selbst auf „Verlassen" getippt hat. Alles andere –
  // gesperrter Bildschirm, weggewischter Tab, Funkloch, leerer Akku – ist eine
  // Pause, und eine Pause kostet den Platz nicht. Früher gab der Warteraum ihn
  // sofort frei; wer wiederkam, saß auf einem neuen Platz und der Host
  // womöglich woanders.
  const gnade = room.phase === "lobby" ? LOBBY_GRACE_MS : SEAT_GRACE_MS;
  if (immediate || gnade <= 0) {
    releaseSeat(room, player.id);
    return;
  }

  if (player.dropTimer) clearTimeout(player.dropTimer);
  player.dropTimer = setTimeout(() => releaseSeat(room, player.id), gnade);

  ensureHost(room);
  // Ist niemand mehr da, fängt die Uhr des leeren Raums an zu laufen. Sie
  // wird abgeräumt, sobald der Erste zurück ist.
  if (!anwesende(room).length) scheduleIdleClose(room);
  // Haengt der Zug an der Person, die gerade weggebrochen ist, laeuft er ohne
  // Zutun weiter – sonst steht der Tisch, bis die Karenzzeit abgelaufen ist.
  if (room.phase === "playing" && room.zug?.amZugId === player.id) {
    if (room.zug.schritt !== "aufdeckung") ueberspringen(room);
  }
  pushState(room);
  if (room.zug) pushZug(room);
  pushRoomList();
}

function releaseSeat(room, id) {
  const player = room.players.get(id);
  if (!player) return;
  if (player.dropTimer) { clearTimeout(player.dropTimer); player.dropTimer = null; }

  const warAmZug = room.zug?.amZugId === id;
  room.players.delete(id);
  room.reihenfolge = room.reihenfolge.filter((x) => x !== id);
  ensureHost(room);

  if (room.players.size === 0) {
    backToLobby(room);
    scheduleIdleClose(room);
    pushRoomList();
    return;
  }

  if (room.phase === "playing") {
    if (lebende(room).length <= 1) {
      finishGame(room);
    } else if (warAmZug && room.zug) {
      // Der Zug haengt an jemandem, den es nicht mehr gibt.
      if (room.zug.schritt === "aufdeckung") weiter(room);
      else ueberspringen(room);
    } else if (room.zug?.vorherId === id && room.zug.schritt === "zweifeln") {
      // Der Ansager ist weg. Sein Wurf liegt beim Server, aufgedeckt werden
      // kann er weiterhin – nur ein Leben verlieren kann er nicht mehr.
      // Deshalb: Runde neu beginnen, statt eine Ansage ohne Gegenueber
      // stehenzulassen.
      neueRunde(room, room.zug.amZugId);
    }
  }

  pushState(room);
  if (room.zug) pushZug(room);
  pushRoomList();
}

// ---------------------------------------------------------------------------
// HTTP + WebSocket
// ---------------------------------------------------------------------------

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};

async function serveStatic(pathname) {
  let rel = decodeURIComponent(pathname).replace(/^\/+/, "");
  if (rel === "" || rel.endsWith("/")) rel += "index.html";
  if (rel.split("/").some((seg) => seg === "..")) {
    return new Response("Nope", { status: 400 });
  }
  const url = new URL(rel, PUBLIC);
  if (!url.href.startsWith(PUBLIC.href)) {
    return new Response("Nope", { status: 400 });
  }
  try {
    const body = await Deno.readFile(url);
    const ext = rel.slice(rel.lastIndexOf("."));
    return new Response(body, {
      headers: {
        "content-type": MIME[ext] ?? "application/octet-stream",
        "cache-control": "no-cache",
      },
    });
  } catch {
    return new Response("Nicht gefunden", { status: 404 });
  }
}

Deno.serve({ port: PORT, hostname: HOST }, (req, info) => {
  const url = new URL(req.url);

  if (url.pathname === "/ws" || url.pathname.endsWith("/ws")) {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket erwartet", { status: 400 });
    }
    const ip = absender(req, info);
    if (!darfVerbinden(ip)) {
      return new Response("Zu viele Verbindungen", { status: 429 });
    }
    const { socket, response } = Deno.upgradeWebSocket(req);
    socket._ip = ip;
    let gezaehlt = false;
    const abmelden = () => {
      if (!gezaehlt) return;
      gezaehlt = false;
      verbindungZu(ip);
    };
    socket.onopen = () => { gezaehlt = true; verbindungAuf(ip); };
    socket.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg && typeof msg.t === "string") {
        // Lebenszeichen fuer die Geisterwache weiter unten.
        if (socket._player) socket._player.lastSeen = Date.now();
        try {
          handle(socket, msg);
        } catch (err) {
          console.error("Fehler beim Verarbeiten:", err);
        }
      }
    };
    socket.onclose = () => { abmelden(); dropPlayer(socket); };
    socket.onerror = () => { abmelden(); dropPlayer(socket); };
    return response;
  }

  return serveStatic(url.pathname);
});

setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (!anwesende(room).length && now - room.lastActivity > 10 * 60_000) {
      destroyRoom(room);
    }
  }
}, 60_000);


// Sicherheitsnetz gegen liegengebliebene Räume – etwa wenn ein Timer beim
// Neustart des Dienstes verlorenging. Es darf niemandem den Platz wegnehmen,
// deshalb die großzügige Grenze: erst wenn selbst ein reservierter Platz
// längst abgelaufen wäre, ist der Raum wirklich tot.
const RAUM_TOT_MS = ROOM_IDLE_MS + SEAT_GRACE_MS;

setInterval(() => {
  const jetzt = Date.now();
  for (const room of [...rooms.values()]) {
    if (anwesende(room).length) continue;
    const zuletzt = Math.max(
      room.lastActivity ?? 0,
      ...[...room.players.values()].map((p) => p.lastSeen ?? 0),
    );
    if (jetzt - zuletzt > RAUM_TOT_MS) destroyRoom(room);
  }
}, 60_000);

/**
 * Die Geisterwache. Gleiche Regel wie in `gemeinsam/raum.js`, hier von Hand:
 * ein Socket, der offen aussieht und keiner mehr ist, ist auf dem Handy der
 * Normalfall - wer wegwischt oder den Bildschirm sperrt, schickt kein FIN.
 * Steht so ein Geist auf dem Hostplatz, wartet die ganze Lobby auf einen
 * Startknopf, den niemand mehr druecken kann (Bugreport 4).
 *
 * `connected` allein ist deshalb kein Nachweis. Der Client meldet sich alle
 * 20 s mit `ping`, auch wenn niemand spielt; jede eingehende Nachricht
 * stempelt `lastSeen`.
 *
 * Die Wache stellt nur fest, dass eine Verbindung tot ist – sie wirft
 * niemanden aus dem Raum. Der Platz geht in dieselbe Karenzzeit wie bei einem
 * sauber geschlossenen Socket. Und sie lässt sich Zeit damit: 180 s statt der
 * früheren 65 s, das sind neun ausgefallene Pings statt zwei.
 */
const GEIST_MS = frist("GEIST_MS", 180_000);

setInterval(() => {
  const jetzt = Date.now();
  for (const room of [...rooms.values()]) {
    for (const player of [...room.players.values()]) {
      if (!player.connected || !player.ws) continue;
      if (jetzt - (player.lastSeen ?? jetzt) <= GEIST_MS) continue;
      const ws = player.ws;
      try { ws.close(4002, "stumm"); } catch { /* war ja schon tot */ }
      dropPlayer(ws);
    }
  }
}, Math.max(5_000, Math.floor(GEIST_MS / 4)));

console.log(`MAEXCHEN läuft auf http://${HOST}:${PORT}/`);
