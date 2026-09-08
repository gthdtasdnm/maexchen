// Client: Verbindung, Warteraum, Zugschleife, Aufdeckung.
//
// Die Rangfolge der Wuerfe steht hier bewusst *nicht*. Der Server schickt
// fertige Ansagemoeglichkeiten mit Beschriftung – so gibt es keine zweite,
// womoeglich abweichende Wertetabelle.

import { starteSprache, t, uebersetze } from "./sprache.js";
import { WOERTER } from "./texte.js";

// Vor allem, was zeichnet: der Warteraum soll gleich in der richtigen
// Sprache dastehen. Deutsch steht im HTML und in den Aufrufen hier.
starteSprache(WOERTER);

const $ = (id) => document.getElementById(id);

// Sitzplatz-Tierchen. Gleiche Liste und gleiche Ableitung wie in den anderen
// Spielen, damit dieselbe Person ueberall dasselbe Zeichen bekommt.
const AVATARS = ["🦊", "🐙", "🦅", "🐺", "🦁", "🐉"];
const avatarFor = (id) =>
  AVATARS[[...String(id)].reduce((a, c) => a + c.charCodeAt(0), 0) % AVATARS.length];

// U+2680 … U+2685 – die Wuerfelaugen als Schriftzeichen. Spart Bilder und
// skaliert mit der Schriftgroesse.
const AUGE = ["", "⚀", "⚁", "⚂", "⚃", "⚄", "⚅"];

const state = {
  you: null,
  code: null,
  room: null,
  zug: null,
  pendingIntent: null,
  visibility: "public",
};

// ---------------------------------------------------------------------------
// Verbindung
// ---------------------------------------------------------------------------

let sock = null;
let retryIn = 500;

// Die eigene Kennung. Gleiche Regel wie in `gemeinsam/schale.js`, hier von
// Hand – dieser Client hat die Schale nicht.
//
// Bis zum 17.08.2026 lag sie im `sessionStorage` und starb mit dem Tab. Auf
// dem Handy schließt Safari Tabs von sich aus; wer zurückkam, war für den
// Server ein neuer Spieler, während sein alter Platz mit dem Hostzeichen
// stehenblieb – und niemand mehr starten konnte. Das war Bugreport 4.
//
// Jetzt `localStorage` plus Herzschlag: der Tab, dem die Kennung gehört,
// frischt sie alle vier Sekunden auf und schreibt seine Tabkennung dazu.
//
//   gleiche Tabkennung        → das sind wir selbst (Neuladen)
//   fremd, Herzschlag frisch  → ein anderer Tab spielt gerade, Finger weg
//   fremd, Herzschlag alt     → niemand da, Kennung übernehmen
//
// Ohne den mittleren Fall zögen sich zwei Tabs abwechselnd den Platz weg.
// Nach zwei Stunden verfällt der Eintrag: dann gibt es den Raum längst nicht
// mehr, und niemand will morgen früh in die Runde von gestern geworfen werden.
const SITZ_KEY = "maexchen";
const HERZ_MS = 4000;
const HERZ_TOT = 12_000;
const SITZ_VERFALL = 2 * 60 * 60 * 1000;
const TAB = (() => {
  try {
    const t = sessionStorage.getItem("spiele_tab") ??
      (crypto.randomUUID?.() ?? String(Date.now()) + String(Math.random()).slice(2));
    sessionStorage.setItem("spiele_tab", t);
    return t;
  } catch {
    return "tab";
  }
})();
let herzUhr = null;

function session() {
  try {
    const s = JSON.parse(localStorage.getItem(SITZ_KEY) ?? "null");
    if (!s || !s.code || !s.token) return null;
    const alt = Date.now() - (s.herz ?? 0);
    if (alt > SITZ_VERFALL) { localStorage.removeItem(SITZ_KEY); return null; }
    if (s.tab !== TAB && alt < HERZ_TOT) return null;
    return s;
  } catch {
    return null;
  }
}

/** Token für genau diesen Raum – sonst nichts, damit kein fremder mitfährt. */
const tokenFuer = (code) => (session()?.code === code ? session().token : undefined);

function saveSession(data) {
  try {
    clearInterval(herzUhr);
    herzUhr = null;
    if (!data) { localStorage.removeItem(SITZ_KEY); return; }
    const schreibe = () => localStorage.setItem(
      SITZ_KEY,
      JSON.stringify({ ...data, tab: TAB, herz: Date.now() }),
    );
    schreibe();
    herzUhr = setInterval(schreibe, HERZ_MS);
  } catch { /* Privatmodus – dann eben ohne Wiedereinstieg */ }
}

function send(msg) {
  if (sock && sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(msg));
}

function connect() {
  // Muss aus dem Basispfad kommen: das Spiel laeuft in Produktion unter
  // /maexchen/, ein festes "/ws" landet auf der Domainwurzel.
  const url = new URL("ws", document.baseURI);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  sock = new WebSocket(url);

  sock.onopen = () => {
    retryIn = 500;
    setStatus("");
    const s = session();
    if (state.pendingIntent) {
      send(state.pendingIntent);
      state.pendingIntent = null;
    } else if (s && s.code && s.token) {
      send({ t: "join", code: s.code, token: s.token, name: s.name });
    } else {
      send({ t: "browse" });
    }
  };

  sock.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    onMessage(msg);
  };

  sock.onclose = () => {
    setStatus(t("c.weg", {}, "Verbindung weg – neuer Versuch …"));
    setTimeout(connect, retryIn);
    retryIn = Math.min(retryIn * 1.8, 8000);
  };
}

// Lebenszeichen alle 20 s. Der Server räumt Verbindungen ab, die 180 s lang
// schweigen (die Geisterwache in `server.js`) – das sind neun Pings Luft.
// Vorher: 25 s Takt gegen 65 s Frist, also zwei; wer eine Weile nur zusah und
// nichts drückte, flog dadurch mitten im Spiel aus dem Raum. Gleicher Takt wie
// in `gemeinsam/schale.js`.
setInterval(() => send({ t: "ping", c: Date.now() }), 20_000);

// ---------------------------------------------------------------------------
// Bildschirme
// ---------------------------------------------------------------------------

function show(name) {
  for (const s of document.querySelectorAll(".screen")) {
    s.classList.toggle("active", s.id === `screen-${name}`);
  }
  if (name === "home") send({ t: "browse" });
}

function setStatus(text) {
  $("status").textContent = text;
  $("status").classList.toggle("show", !!text);
}

function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.classList.add("show");
  clearTimeout(toast._id);
  toast._id = setTimeout(() => t.classList.remove("show"), 2600);
}

function escapeHtml(s) {
  return String(s).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

// ---------------------------------------------------------------------------
// Nachrichten vom Server
// ---------------------------------------------------------------------------

function onMessage(msg) {
  switch (msg.t) {
    case "rooms":
      renderRooms(msg.rooms);
      break;

    case "joined":
      state.you = msg.you;
      state.code = msg.code;
      saveSession({ code: msg.code, token: msg.token, name: $("name").value.trim() });
      location.hash = msg.code;
      break;

    case "room":
      state.room = msg;
      if (msg.phase !== "playing") state.zug = null;
      renderRoom();
      break;

    case "zug":
      state.zug = msg;
      renderZug();
      break;

    case "final":
      renderFinal(msg);
      break;

    case "error":
      toast(msg.msg);
      show("home");
      break;
  }
}

// ---------------------------------------------------------------------------
// Offene Raeume
// ---------------------------------------------------------------------------

function renderRooms(list) {
  const box = $("roomList");
  $("roomsCount").textContent = list.length ? `(${list.length})` : "";
  if (!list.length) {
    box.innerHTML = `<p class="rooms-empty">${
      t("c.keinRaum", {}, "Gerade ist kein Raum offen. Eröffne einen – er erscheint dann bei den anderen in der Liste.")
    }</p>`;
    return;
  }
  box.innerHTML = list.map((r) => `
    <button class="roomrow" data-code="${escapeHtml(r.code)}">
      <span class="roomrow-name">${escapeHtml(r.host)}</span>
      <span class="roomrow-meta">${r.leben} Leben</span>
      <span class="roomrow-count">${r.count}/${r.max}</span>
    </button>`).join("");

  for (const b of box.querySelectorAll(".roomrow")) {
    b.addEventListener("click", () => joinCode(b.dataset.code));
  }
}

// Gemeinsam mit den anderen Spielen: wer bei einem seinen Namen eintippt,
// findet ihn beim naechsten schon vor.
const NAME_KEY = "spiele_name";

function meinName() {
  return $("name").value.trim();
}

function joinCode(code) {
  try {
    localStorage.setItem(NAME_KEY, meinName());
  } catch { /* egal */ }
  state.pendingIntent = { t: "join", code, token: tokenFuer(code), name: meinName() };
  if (sock?.readyState === WebSocket.OPEN) {
    send(state.pendingIntent);
    state.pendingIntent = null;
  }
}

function verlassen() {
  send({ t: "leave" });
  saveSession(null);
  state.room = null;
  state.zug = null;
  state.you = null;
  location.hash = "";
  show("home");
}

// ---------------------------------------------------------------------------
// Startseite
// ---------------------------------------------------------------------------

for (const b of document.querySelectorAll("[data-vis]")) {
  b.addEventListener("click", () => {
    state.visibility = b.dataset.vis;
    for (const x of document.querySelectorAll("[data-vis]")) {
      x.classList.toggle("sel", x === b);
    }
  });
}

$("createBtn").addEventListener("click", () => {
  try {
    localStorage.setItem(NAME_KEY, meinName());
  } catch { /* egal */ }
  state.pendingIntent = {
    t: "create",
    name: meinName(),
    isPublic: state.visibility === "public",
  };
  if (sock?.readyState === WebSocket.OPEN) {
    send(state.pendingIntent);
    state.pendingIntent = null;
  }
});

$("joinBtn").addEventListener("click", () => {
  const code = $("codeInput").value.toUpperCase().trim();
  if (code.length < 3) return toast(t("c.codeBitte", {}, "Bitte den vierstelligen Code eingeben"));
  joinCode(code);
});

$("codeInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("joinBtn").click();
});

$("helpBtn").addEventListener("click", () => { $("help").hidden = false; });
$("helpClose").addEventListener("click", () => { $("help").hidden = true; });

// ---------------------------------------------------------------------------
// Warteraum
// ---------------------------------------------------------------------------

function renderRoom() {
  const r = state.room;
  if (!r) return;

  if (r.phase === "final") return; // das Endbild steht schon
  if (r.phase === "playing") {
    renderPunktleiste();
    return;                        // den Spielbildschirm zeichnet renderZug()
  }

  show("lobby");

  $("roomCode").textContent = r.code;
  const da = r.players.filter((p) => p.connected).length;
  $("lobbyCount").textContent = `${da}/${r.maxPlayers}`;
  $("roomVis").textContent =
    (r.isPublic
      ? t("c.oeffentlich", {}, "Öffentlich – steht in der Liste")
      : t("c.privat", {}, "Privat – nur mit Code")) +
    ` · ${r.settings.leben} Leben`;

  const list = $("playerList");
  list.textContent = "";
  const plaetze = Math.max(r.players.length + 1, 4);
  for (let i = 0; i < Math.min(plaetze, r.maxPlayers); i++) {
    const p = r.players[i];
    const card = document.createElement("div");
    card.className = "seat" + (p ? "" : " empty") +
      (p?.ready ? " ready" : "") + (p && !p.connected ? " off" : "");
    if (!p) {
      card.innerHTML =
        `<div class="av">🪑</div><div class="nm">${t("c.frei", {}, "frei")}</div>` +
        `<div class="st">${t("c.wartet", {}, "wartet")}</div>`;
    } else {
      card.innerHTML = `
        <div class="av">${avatarFor(p.id)}</div>
        <div class="nm">${escapeHtml(p.name)}${p.id === state.you ? t("c.du", {}, " (du)") : ""}</div>
        <div class="st">${
        !p.connected
          ? t("mx.weg", {}, "weg")
          : p.host
          ? t("mx.startet", {}, "startet")
          : p.ready
          ? t("mx.bereit", {}, "✓ bereit")
          : t("c.wartet", {}, "wartet")
      }</div>
        ${p.host ? `<div class="host">${t("c.host", {}, "HOST")}</div>` : ""}`;
    }
    list.append(card);
  }

  const isHost = r.hostId === state.you;
  const me = r.players.find((p) => p.id === state.you);
  $("hostControls").hidden = !isHost;
  $("guestControls").hidden = isHost;

  for (const b of document.querySelectorAll("[data-leben]")) {
    b.classList.toggle("sel", Number(b.dataset.leben) === r.settings.leben);
  }
  for (const b of document.querySelectorAll("[data-strafe]")) {
    b.classList.toggle("sel", (b.dataset.strafe === "2") === r.settings.doppelStrafe);
  }
  for (const b of document.querySelectorAll("[data-lobbyvis]")) {
    b.classList.toggle("sel", (b.dataset.lobbyvis === "public") === r.isPublic);
  }

  const here = r.players.filter((p) => p.connected);
  const others = here.filter((p) => p.id !== r.hostId);
  const allReady = others.every((p) => p.ready);
  $("startBtn").disabled = here.length < 2 || !allReady;
  $("startHint").textContent = here.length < 2
    ? t("mx.zuZweit", {}, "Zu zweit geht es los – allein glaubt einem niemand etwas.")
    : allReady
    ? t("c.alleBereit", {}, "Alle bereit!")
    : t("mx.warten", {}, "Warten auf die anderen …");

  $("readyBtn").textContent = me?.ready
    ? t("mx.dochNicht", {}, "Doch nicht bereit")
    : t("schale.bereitKnopf", {}, "Bereit!");
  $("readyBtn").classList.toggle("on", !!me?.ready);
}

$("readyBtn").addEventListener("click", () => {
  const me = state.room?.players.find((p) => p.id === state.you);
  send({ t: "ready", value: !me?.ready });
});

$("startBtn").addEventListener("click", () => send({ t: "start" }));
// Zwei Stufen, aber nur wo es weh tut: im Warteraum kostet ein Fehlgriff
// nichts, in der laufenden Runde das Blatt. Seit dem 08.09.2026 ist dieser
// Knopf der einzige Weg, den Platz wirklich aufzugeben – alles andere
// (weggewischt, gesperrt, Funkloch) hält der Server minutenlang frei. Der
// Knopf schreibt sich dafür kurz um, statt einen Dialog aufzumachen:
// `confirm()` blockiert auf dem Handy die ganze Seite, und die Verbindung
// läuft derweil weiter.
const BEDENK_MS = 4000;

function knopfRaus(b) {
  if (!b) return;
  let scharf = null;
  const zurueck = () => {
    clearTimeout(scharf);
    scharf = null;
    if (b.dataset.wortlaut != null) b.textContent = b.dataset.wortlaut;
    b.classList.remove("fragt");
  };
  b.addEventListener("click", () => {
    const raum = state.room;
    if (!raum || raum.phase === "lobby") return verlassen();
    if (scharf) { zurueck(); return verlassen(); }
    b.dataset.wortlaut = b.textContent;
    b.textContent = t("schale.wirklichRaus", {}, "Wirklich raus?");
    b.classList.add("fragt");
    scharf = setTimeout(zurueck, BEDENK_MS);
  });
}

knopfRaus($("leaveBtn"));
// Derselbe Weg hinaus von überall: Lobby, Spielbildschirm, Endstand.
for (const b of document.querySelectorAll("[data-raus]")) knopfRaus(b);


for (const b of document.querySelectorAll("[data-leben]")) {
  b.addEventListener("click", () => send({ t: "settings", leben: Number(b.dataset.leben) }));
}
for (const b of document.querySelectorAll("[data-strafe]")) {
  b.addEventListener("click", () =>
    send({ t: "settings", doppelStrafe: b.dataset.strafe === "2" })
  );
}
for (const b of document.querySelectorAll("[data-lobbyvis]")) {
  b.addEventListener("click", () =>
    send({ t: "settings", isPublic: b.dataset.lobbyvis === "public" })
  );
}

$("copyBtn").addEventListener("click", async () => {
  const link = location.origin + location.pathname + "#" + (state.code ?? "");
  try {
    await navigator.clipboard.writeText(link);
    toast(t("schale.kopiert", {}, "Link kopiert"));
  } catch {
    // Ohne Zwischenablage (http, altes Handy) bleibt nur Vorlesen.
    toast(link);
  }
});

// ---------------------------------------------------------------------------
// Spielbildschirm
// ---------------------------------------------------------------------------

function knopf(label, cls, fn) {
  const b = document.createElement("button");
  b.className = "btn " + cls;
  b.textContent = label;
  b.addEventListener("click", fn);
  return b;
}

function zeigeWuerfel(wurf) {
  $("wuerfelPaar").hidden = !wurf;
  $("becherZu").hidden = !!wurf;
  if (wurf) {
    $("w1").textContent = AUGE[wurf.a];
    $("w2").textContent = AUGE[wurf.b];
  }
}

function renderZug() {
  const z = state.zug;
  if (!z || state.room?.phase !== "playing") return;
  show("game");

  const isHost = state.room.hostId === state.you;
  const binDran = z.amZugId === state.you;

  $("rundeNo").textContent = String(z.runde);
  $("endeBtn").hidden = !isHost;

  // Die liegende Ansage steht oben rechts – sie ist der Bezugspunkt fuer alles,
  // was man als Naechster tun kann.
  const tag = $("ansageTag");
  tag.hidden = z.ansage == null;
  if (z.ansage != null) {
    tag.textContent = `${z.vorherName ?? "?"}: ${z.ansageText}`;
    tag.classList.toggle("maexchen", z.ansage === 21);
  }

  $("dranAv").textContent = avatarFor(z.amZugId);
  $("dranName").textContent = binDran ? t("mx.du", {}, "Du") : z.amZugName;
  $("dranRolle").textContent = !z.amZugDa
    ? t("mx.istWeg", {}, "ist gerade weg")
    : z.schritt === "wuerfeln"
    ? (binDran ? t("mx.hastBecher", {}, "hast den Becher") : t("mx.hatBecher", {}, "hat den Becher"))
    : z.schritt === "ansagen"
    ? (binDran ? t("mx.sagstAn", {}, "sagst an") : t("mx.sagtAn", {}, "sagt gleich an"))
    : z.schritt === "zweifeln"
    ? (binDran ? t("mx.glaubstDu", {}, "glaubst du das?") : t("mx.ueberlegt", {}, "überlegt"))
    : t("mx.aufgedeckt", {}, "aufgedeckt");

  // --- Becher ---------------------------------------------------------------
  const auf = $("aufdeckung");
  auf.hidden = z.schritt !== "aufdeckung";
  const becher = $("becher");
  becher.classList.toggle("offen", !!z.meinWurf || z.schritt === "aufdeckung");

  if (z.schritt === "aufdeckung" && z.aufdeckung) {
    const a = z.aufdeckung;
    zeigeWuerfel(a.wurf);
    $("becherText").textContent = t(
      "mx.sagteWurf",
      { name: a.ansagerName, ansage: a.ansageText, wurf: a.wurfText },
      `${a.ansagerName} sagte ${a.ansageText} – gewürfelt war ${a.wurfText}.`,
    );
    becher.classList.toggle("gelogen", !a.gedeckt);
    becher.classList.toggle("gedeckt", a.gedeckt);

    const wer = a.verliererId === state.you
      ? t("mx.duVerlierst", {}, "Du verlierst")
      : t("mx.verliert", { name: a.verliererName }, `${a.verliererName} verliert`);
    auf.innerHTML = `
      <p class="auf-urteil ${a.gedeckt ? "wahr" : "luege"}">
        ${
      a.gedeckt
        ? t("mx.gedeckt", {}, "Die Ansage war gedeckt.")
        : t("mx.gelogen", {}, "Gelogen!")
    }
      </p>
      <p class="auf-folge">${escapeHtml(wer)}
        ${
      a.strafe === 2
        ? t("mx.zweiLeben", {}, "<b>zwei Leben</b>")
        : t("mx.einLeben", {}, "ein Leben")
    }.
        ${a.raus ? t("mx.undRaus", {}, "<b>Und ist raus.</b>") : ""}</p>
      ${
      a.strafe === 2
        ? `<p class="auf-klein">${
          t("mx.doppelt", {}, "Ein echtes Mäxchen anzuzweifeln kostet doppelt.")
        }</p>`
        : ""
    }`;
  } else {
    becher.classList.remove("gelogen", "gedeckt");
    zeigeWuerfel(z.meinWurf);
    $("becherText").textContent = z.meinWurf
      ? t("mx.nurDu", {}, "Nur du siehst das.")
      : z.schritt === "wuerfeln"
      ? (binDran
        ? t("mx.schuetteln", {}, "Schütteln!")
        : t("mx.schuetteltGleich", { name: z.amZugName }, `${z.amZugName} schüttelt gleich.`))
      : z.schritt === "ansagen"
      ? t("mx.hatGewuerfelt", { name: z.amZugName }, `${z.amZugName} hat gewürfelt.`)
      : "";
  }

  // --- Ansagetastatur -------------------------------------------------------
  const box = $("ansageBox");
  box.hidden = !(binDran && z.schritt === "ansagen" && z.moeglich);
  if (!box.hidden) {
    $("ansageKopf").textContent = z.ansage == null
      ? t("mx.sagAn", {}, "Sag an – frei heraus.")
      : t("mx.hoeherAls", { was: z.ansageText }, `Höher als ${z.ansageText}:`);
    const gitter = $("ansageGitter");
    gitter.textContent = "";
    for (const m of z.moeglich) {
      const b = document.createElement("button");
      b.className = "ansage" + (m.gedeckt ? " gedeckt" : "") + (m.w === 21 ? " maexchen" : "");
      b.textContent = m.text;
      b.addEventListener("click", () => send({ t: "ansage", wert: m.w }));
      gitter.append(b);
    }
    const gedeckte = z.moeglich.filter((m) => m.gedeckt).length;
    $("ansageFuss").textContent = gedeckte
      ? t("mx.gruenGedeckt", {}, "Grün ist von deinem Wurf gedeckt. Alles andere ist gelogen – was völlig erlaubt ist.")
      : t("mx.musstLuegen", {}, "Dein Wurf deckt nichts davon. Du musst lügen.");
  }

  // --- Knoepfe --------------------------------------------------------------
  const akt = $("aktionen");
  akt.textContent = "";
  let hint = "";

  if (z.schritt === "wuerfeln") {
    if (binDran) {
      akt.append(knopf(t("mx.becherSchuetteln", {}, "Becher schütteln"), "primary big",
        () => send({ t: "schuetteln" })));
      hint = t("mx.zweiWuerfel", {}, "Zwei Würfel, nur für dich.");
    } else {
      hint = z.amZugDa
        ? t("mx.istAmZug", { name: z.amZugName }, `${z.amZugName} ist am Zug.`)
        : t("mx.istGeradeWeg", { name: z.amZugName }, `${z.amZugName} ist gerade weg.`);
    }
  } else if (z.schritt === "ansagen") {
    if (!binDran) {
      hint = t("mx.ueberlegtAnsage", { name: z.amZugName }, `${z.amZugName} überlegt, was er ansagt.`);
    }
  } else if (z.schritt === "zweifeln") {
    if (binDran) {
      if (z.kannGlauben) {
        akt.append(knopf(t("mx.ichGlaube", {}, "Ich glaube"), "wahl glaub", () => send({ t: "glauben" })));
        akt.append(knopf(t("mx.glaubNicht", {}, "Ich glaub’s nicht"), "wahl zweifel",
          () => send({ t: "aufdecken" })));
        hint = t("mx.glaubstDuHint", { was: z.ansageText },
          `Glaubst du, wird geschüttelt – und du musst ${z.ansageText} überbieten.`);
      } else {
        akt.append(knopf(t("mx.aufdecken", {}, "Aufdecken"), "wahl zweifel big",
          () => send({ t: "aufdecken" })));
        hint = t("mx.maexchenHint", {}, "Ein Mäxchen lässt sich nicht überbieten. Aufdecken ist alles, was bleibt – und kostet dich zwei Leben, wenn es stimmt.");
      }
    } else {
      hint = t("mx.entscheidet", { name: z.amZugName },
        `${z.amZugName} entscheidet: glauben oder aufdecken.`);
    }
  } else if (z.schritt === "aufdeckung") {
    const a = z.aufdeckung;
    const beteiligt = state.you === a?.zweiflerId || state.you === a?.ansagerId;
    if (beteiligt || isHost) {
      akt.append(knopf(t("mx.weiter", {}, "Weiter"), "primary big", () => send({ t: "weiter" })));
      // Wer verloren hat, faengt an – das ist die Regel, und sie erklaert sich
      // am besten genau hier.
      hint = a?.raus
        ? t("mx.naechsterFaengt", {}, "Der Nächste fängt die neue Runde an.")
        : a
        ? t(
          "mx.faengtAn",
          { wer: a.verliererId === state.you ? t("mx.duFaengst", {}, "Du fängst") : a.verliererName + t("mx.faengt", {}, " fängt") },
          `${a.verliererId === state.you ? "Du fängst" : a.verliererName + " fängt"} die nächste Runde an.`,
        )
        : "";
    } else {
      hint = t("mx.gleichWeiter", {}, "Weiter geht’s gleich.");
    }
  }

  // Der Notausgang, wenn jemand haengt: sich selbst darf jeder weiterreichen,
  // fremde nur der Host und nur bei Abwesenheit.
  if (z.schritt !== "aufdeckung") {
    if (binDran) {
      akt.append(knopf(t("mx.aussetzen", {}, "Aussetzen"), "ghost sm",
        () => send({ t: "ueberspringen" })));
    } else if (isHost && !z.amZugDa) {
      akt.append(knopf(t("mx.ueberspringen", {}, "Überspringen"), "ghost sm",
        () => send({ t: "ueberspringen" })));
    }
  }

  $("rundenHint").textContent = hint;
  renderPunktleiste();
}

function renderPunktleiste() {
  const r = state.room;
  if (!r) return;
  const bar = $("punktleiste");
  bar.textContent = "";
  // In Sitzordnung, nicht nach Punkten sortiert: die Leiste ist hier auch die
  // Anzeige, wer nach wem drankommt.
  const reihe = (r.reihenfolge?.length ? r.reihenfolge : r.players.map((p) => p.id))
    .map((id) => r.players.find((p) => p.id === id))
    .filter(Boolean);
  for (const p of reihe) {
    const chip = document.createElement("div");
    chip.className = "chip" + (p.id === state.you ? " me" : "") +
      (p.connected ? "" : " gone") +
      (p.leben <= 0 ? " raus" : "") +
      (state.zug && p.id === state.zug.amZugId ? " amzug" : "");
    chip.innerHTML = `
      <span class="chip-av">${avatarFor(p.id)}</span>
      <span class="chip-name">${escapeHtml(p.name)}</span>
      <span class="chip-leben">${p.leben > 0 ? "♥".repeat(p.leben) : "✕"}</span>`;
    bar.append(chip);
  }
}

$("endeBtn").addEventListener("click", () => send({ t: "ende" }));

// ---------------------------------------------------------------------------
// Endstand
// ---------------------------------------------------------------------------

function renderFinal(msg) {
  show("final");
  const t = msg.tabelle;
  $("finalSub").textContent = t("mx.rundenGespielt", { n: msg.runden },
    `${msg.runden} Runde${msg.runden === 1 ? "" : "n"} gespielt`);

  const ol = $("podium");
  ol.textContent = "";
  for (const p of t) {
    const li = document.createElement("li");
    li.className = "podest" + (p.id === state.you ? " me" : "") + (p.platz === 1 ? " sieg" : "");
    const titel = p.platz === 1
      ? t("mx.gewinnt", {}, "gewinnt")
      : p.entlarvt > p.ertappt
      ? t("mx.entlarvt", { n: p.entlarvt }, `${p.entlarvt}× jemanden entlarvt`)
      : p.ertappt
      ? t("mx.ertappt", { n: p.ertappt }, `${p.ertappt}× beim Lügen erwischt`)
      : "";
    li.innerHTML = `
      <span class="podest-platz">${p.platz}.</span>
      <span class="podest-av">${avatarFor(p.id)}</span>
      <span class="podest-name">${escapeHtml(p.name)}
        ${titel ? `<small>${escapeHtml(titel)}</small>` : ""}</span>
      <span class="podest-zahl">${p.leben > 0 ? "♥".repeat(p.leben) : "✕"}</span>`;
    ol.append(li);
  }

  const isHost = state.room?.hostId === state.you;
  $("againBtn").hidden = !isHost;
  $("againHint").textContent = isHost
    ? t("mx.zurueckWarteraum", {}, "Zurück in den Warteraum – dort könnt ihr die Leben umstellen.")
    : t("schale.zurueckWarteraum", {}, "Der Host holt alle zurück in den Warteraum.");
}

$("againBtn").addEventListener("click", () => send({ t: "again" }));

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

try {
  const gemerkt = localStorage.getItem(NAME_KEY);
  if (gemerkt) $("name").value = gemerkt;
} catch { /* egal */ }

// Geteilter Link mit #CODE: Code eintragen und – wenn der Name schon feststeht –
// direkt beitreten.
const hash = location.hash.replace("#", "").toUpperCase().trim();
if (hash.length >= 3 && hash.length <= 5) {
  $("codeInput").value = hash;
  if (!session()?.token && $("name").value.trim()) {
    state.pendingIntent = { t: "join", code: hash, token: tokenFuer(hash), name: meinName() };
  }
}

connect();
