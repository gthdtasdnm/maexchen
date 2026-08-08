// Spielt den ganzen Ablauf mit drei Clients durch: Raum, Warteraum, Schuetteln,
// Ansagen, Glauben, Aufdecken, Lebensverlust, Maexchen-Sonderfall, Ausscheiden,
// Endstand, Neustart.
//
// Kein Testrahmen, keine Abhaengigkeit – das Skript wirft, wenn etwas nicht
// stimmt, und schreibt sonst mit, was passiert ist. Der Server muss dafuer
// laufen:
//
//   deno task dev            (in einer zweiten Sitzung)
//   deno task probe
// Gegen die Live-Fassung statt gegen den lokalen Server:
//   WS_URL=wss://inf-zeus.de/maexchen/ws deno task probe

import { RANGFOLGE, rang } from "./wuerfel.js";

const PORT = Deno.env.get("PORT") ?? "8075";
const URL_WS = Deno.env.get("WS_URL") ?? `ws://127.0.0.1:${PORT}/ws`;

function client(name) {
  const c = {
    name, ws: new WebSocket(URL_WS), you: null, room: null, zug: null,
    final: null, fehler: [],
  };
  c.ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.t === "joined") c.you = m.you;
    if (m.t === "room") c.room = m;
    if (m.t === "zug") c.zug = m;
    if (m.t === "final") c.final = m;
    if (m.t === "error") c.fehler.push(m.msg);
  };
  c.send = (m) => c.ws.send(JSON.stringify(m));
  c.offen = new Promise((res) => { c.ws.onopen = res; });
  return c;
}

const warte = (ms) => new Promise((r) => setTimeout(r, ms));

async function bis(bedingung, was, ms = 3000) {
  const ende = Date.now() + ms;
  while (Date.now() < ende) {
    if (bedingung()) return;
    await warte(25);
  }
  throw new Error("Zeitüberschreitung: " + was);
}

// --- Erst die Wertetabelle selbst, ohne Server ------------------------------

if (RANGFOLGE.length !== 21) throw new Error("Rangfolge hat nicht 21 Einträge");
if (new Set(RANGFOLGE).size !== 21) throw new Error("Rangfolge enthält Doppelte");
if (rang(21) !== 20) throw new Error("Mäxchen ist nicht der höchste Wert");
if (rang(31) !== 0) throw new Error("31 ist nicht der niedrigste Wert");
if (!(rang(11) > rang(65))) throw new Error("Pasch schlägt keinen gemischten Wurf");
if (!(rang(66) < rang(21))) throw new Error("Mäxchen schlägt keinen Pasch");
for (let i = 1; i < RANGFOLGE.length; i++) {
  if (rang(RANGFOLGE[i]) <= rang(RANGFOLGE[i - 1])) {
    throw new Error("Rangfolge ist nicht streng aufsteigend bei " + RANGFOLGE[i]);
  }
}
console.log("ok  Wertetabelle: 21 Werte, streng aufsteigend, 21 ganz oben");

// --- Jetzt der Server -------------------------------------------------------

const A = client("Anna"), B = client("Ben"), C = client("Cem");
await Promise.all([A.offen, B.offen, C.offen]);

A.send({ t: "create", name: "Anna", isPublic: true });
await bis(() => A.room, "Raum angelegt");
const code = A.room.code;
console.log("Raum:", code);

B.send({ t: "join", code, name: "Ben" });
C.send({ t: "join", code, name: "Cem" });
await bis(() => A.room.players.length === 3, "drei Spieler");

// Start muss ohne „bereit" scheitern.
A.send({ t: "start" });
await warte(150);
if (A.room.phase !== "lobby") throw new Error("Start ging ohne Bereit durch");
console.log("ok  Start blockiert, solange nicht alle bereit sind");

B.send({ t: "ready", value: true });
C.send({ t: "ready", value: true });
await bis(() => A.room.players.every((p) => p.ready || p.host), "alle bereit");

A.send({ t: "settings", leben: 3, doppelStrafe: true });
await warte(100);
A.send({ t: "start" });
await bis(() => A.zug && A.room.phase === "playing", "Runde 1 läuft");
if (A.room.players.every((p) => p.leben === 3) === false) {
  throw new Error("Nicht alle starten mit 3 Leben");
}
console.log("ok  alle starten mit 3 Leben");

const alle = () => ({ [A.you]: A, [B.you]: B, [C.you]: C });
const amZug = () => alle()[A.zug.amZugId];
const andere = (c) => [A, B, C].filter((x) => x !== c);

// --- Geheimhaltung: der Wurf darf nur an die Person am Zug --------------------

await bis(() => A.zug.schritt === "wuerfeln", "Becher liegt bereit");
{
  const dran = amZug();
  // Fremdzugriff: wer nicht am Zug ist, darf nicht schuetteln.
  andere(dran)[0].send({ t: "schuetteln" });
  await warte(120);
  if (A.zug.schritt !== "wuerfeln") throw new Error("Fremder konnte schütteln");
  console.log("ok  nur wer am Zug ist, darf schütteln");

  dran.send({ t: "schuetteln" });
  await bis(() => dran.zug.schritt === "ansagen", "geschüttelt");
  if (!dran.zug.meinWurf) throw new Error("Der Würfelnde sieht seinen Wurf nicht");
  for (const x of andere(dran)) {
    if (x.zug.meinWurf) throw new Error(`${x.name} sieht einen fremden Wurf!`);
    if (x.zug.moeglich) throw new Error(`${x.name} bekommt fremde Ansagemöglichkeiten`);
  }
  console.log(`ok  Wurf ${dran.zug.meinWurf.a}/${dran.zug.meinWurf.b} nur bei ${dran.name}`);

  // Erste Ansage: alles erlaubt.
  if (dran.zug.moeglich.length !== 21) {
    throw new Error("Erste Ansage bietet nicht alle 21 Werte");
  }
  // „gedeckt" muss zum eigenen Wurf passen.
  const eigen = dran.zug.meinWurf.wert;
  for (const m of dran.zug.moeglich) {
    const soll = rang(eigen) >= rang(m.w);
    if (m.gedeckt !== soll) throw new Error(`gedeckt falsch für ${m.w}`);
  }
  console.log("ok  Gedeckt-Markierung stimmt mit dem eigenen Wurf überein");
}

// --- Ansage, Ueberbieten, Glauben --------------------------------------------

{
  const dran = amZug();
  // Eine bewusst niedrige Ansage, damit danach noch etwas uebrig bleibt.
  dran.send({ t: "ansage", wert: 31 });
  await bis(() => A.zug.ansage === 31, "Ansage 31 liegt");
  if (A.zug.amZugId === dran.you) throw new Error("Der Zug ist nicht weitergegangen");
  console.log(`ok  ${dran.name} sagt 31 an, der Zug geht weiter an ${A.zug.amZugName}`);

  // Ungueltige Ansage (nicht hoeher) muss abprallen.
  const naechst = amZug();
  naechst.send({ t: "glauben" });
  await bis(() => naechst.zug.schritt === "wuerfeln", "glaubt und schüttelt");
  naechst.send({ t: "schuetteln" });
  await bis(() => naechst.zug.schritt === "ansagen", "geschüttelt");
  if (naechst.zug.moeglich.some((m) => rang(m.w) <= rang(31))) {
    throw new Error("Es wurden Ansagen angeboten, die 31 nicht überbieten");
  }
  naechst.send({ t: "ansage", wert: 31 });
  await warte(120);
  if (A.zug.ansage !== 31 || A.zug.amZugId !== naechst.you) {
    throw new Error("Eine nicht überbietende Ansage ging durch");
  }
  console.log("ok  eine Ansage, die nicht überbietet, prallt ab");

  naechst.send({ t: "ansage", wert: 32 });
  await bis(() => A.zug.ansage === 32, "Ansage 32 liegt");
}

// --- Aufdecken: eine Seite muss ein Leben verlieren --------------------------

{
  const zweifler = amZug();
  const ansagerId = A.zug.vorherId;
  const lebenVorher = Object.fromEntries(A.room.players.map((p) => [p.id, p.leben]));

  zweifler.send({ t: "aufdecken" });
  await bis(() => A.zug.schritt === "aufdeckung", "aufgedeckt");
  const a = A.zug.aufdeckung;
  console.log(`    ${a.ansagerName} sagte ${a.ansageText}, gewürfelt war ${a.wurfText}` +
    ` → ${a.gedeckt ? "gedeckt" : "gelogen"}, ${a.verliererName} verliert ${a.strafe}`);

  // Verlierer muss zur Wahrheit passen.
  const sollVerlierer = a.gedeckt ? zweifler.you : ansagerId;
  if (a.verliererId !== sollVerlierer) throw new Error("Falscher Verlierer");

  // Der Wurf ist jetzt fuer alle sichtbar.
  for (const x of [A, B, C]) {
    if (!x.zug.aufdeckung?.wurf) throw new Error(`${x.name} sieht die Aufdeckung nicht`);
  }
  console.log("ok  Verlierer korrekt, Wurf für alle sichtbar");

  await bis(() => A.room.players.some((p) => p.leben < lebenVorher[p.id]), "Leben abgezogen");
  const verlorene = A.room.players
    .filter((p) => p.leben < lebenVorher[p.id])
    .map((p) => lebenVorher[p.id] - p.leben);
  if (verlorene.length !== 1 || verlorene[0] !== a.strafe) {
    throw new Error("Es wurde nicht genau einmal die richtige Strafe abgezogen");
  }
  console.log("ok  genau ein Spieler verliert genau die angesagte Strafe");

  // Der Verlierer faengt die naechste Runde an.
  zweifler.send({ t: "weiter" });
  await bis(() => A.zug.schritt === "wuerfeln" && A.zug.ansage === null, "neue Runde");
  if (A.zug.amZugId !== a.verliererId) {
    throw new Error("Nicht der Verlierer fängt die neue Runde an");
  }
  console.log("ok  der Verlierer der Aufdeckung beginnt die neue Runde");
}

// --- Maexchen: laesst sich nicht ueberbieten ---------------------------------

{
  const dran = amZug();
  dran.send({ t: "schuetteln" });
  await bis(() => dran.zug.schritt === "ansagen", "geschüttelt");
  dran.send({ t: "ansage", wert: 21 });
  await bis(() => A.zug.ansage === 21, "Mäxchen angesagt");

  if (A.zug.kannGlauben) throw new Error("Nach einem Mäxchen wird noch Glauben angeboten");
  const naechst = amZug();
  naechst.send({ t: "glauben" });
  await warte(150);
  if (naechst.zug.schritt !== "zweifeln") {
    throw new Error("Man konnte ein Mäxchen glauben und weiterwürfeln");
  }
  console.log("ok  ein angesagtes Mäxchen lässt sich nur aufdecken, nicht überbieten");

  const lebenVorher = Object.fromEntries(A.room.players.map((p) => [p.id, p.leben]));
  naechst.send({ t: "aufdecken" });
  await bis(() => A.zug.schritt === "aufdeckung", "Mäxchen aufgedeckt");
  const a = A.zug.aufdeckung;
  if (a.gedeckt && a.strafe !== 2) {
    throw new Error("Ein echtes Mäxchen anzuzweifeln kostete nicht doppelt");
  }
  if (!a.gedeckt && a.strafe !== 2 && a.strafe !== 1) throw new Error("Unerwartete Strafe");
  const abzug = A.room.players.map((p) => lebenVorher[p.id] - p.leben).filter((d) => d > 0);
  if (abzug.length !== 1 || abzug[0] !== a.strafe) throw new Error("Strafe falsch verbucht");
  console.log(`ok  Mäxchen aufgedeckt: ${a.gedeckt ? "war echt" : "war gelogen"},` +
    ` Strafe ${a.strafe}`);
  A.send({ t: "weiter" });
  await bis(() => A.zug.schritt !== "aufdeckung", "weiter nach Mäxchen");
}

// --- Bis jemand ausscheidet --------------------------------------------------

let notaus = 0;
while (!A.final && A.room.players.every((p) => p.leben > 0) && notaus++ < 400) {
  const z = A.zug;
  if (!z) { await warte(30); continue; }
  const dran = alle()[z.amZugId];
  if (!dran) { await warte(30); continue; }

  if (z.schritt === "wuerfeln") {
    dran.send({ t: "schuetteln" });
    await bis(() => dran.zug.schritt !== "wuerfeln" || A.final, "geschüttelt", 2000);
  } else if (z.schritt === "ansagen") {
    // Immer die niedrigstmoegliche Ansage – so kommt es schnell zum Aufdecken.
    const m = dran.zug.moeglich?.[0];
    if (!m) { await warte(30); continue; }
    dran.send({ t: "ansage", wert: m.w });
    await bis(() => A.zug.ansage === m.w || A.final, "angesagt", 2000);
  } else if (z.schritt === "zweifeln") {
    dran.send({ t: "aufdecken" });
    await bis(() => A.zug.schritt === "aufdeckung" || A.final, "aufgedeckt", 2000);
  } else if (z.schritt === "aufdeckung") {
    A.send({ t: "weiter" });
    await bis(() => A.zug.schritt !== "aufdeckung" || A.final, "weiter", 2000);
  }
}
if (notaus >= 400) throw new Error("Die Partie kam nicht voran");

const raus = A.room.players.filter((p) => p.leben === 0);
console.log(`ok  nach ${notaus} Schritten ausgeschieden: ${raus.map((p) => p.name).join(", ")}`);
if (raus.some((p) => p.platz == null)) throw new Error("Ausgeschiedener ohne Platzierung");
console.log("ok  wer ausscheidet, bekommt sofort eine Platzierung");

// --- Endstand ----------------------------------------------------------------

if (!A.final) {
  A.send({ t: "ende" });
  await bis(() => A.final, "Endstand");
}
console.log(`\nEndstand nach ${A.final.runden} Runden:`);
for (const p of A.final.tabelle) {
  console.log(`  ${String(p.platz).padStart(2)}. ${p.name.padEnd(6)} ` +
    `${p.leben} Leben, ${p.ertappt}× ertappt, ${p.entlarvt}× entlarvt`);
}
const plaetze = A.final.tabelle.map((p) => p.platz);
if (new Set(plaetze).size !== plaetze.length) throw new Error("Doppelte Platzierung");
if (Math.min(...plaetze) !== 1) throw new Error("Es gibt keinen ersten Platz");
console.log("ok  Platzierungen eindeutig, genau ein erster Platz");

A.send({ t: "again" });
await bis(() => A.room.phase === "lobby", "zurück im Warteraum");
if (A.room.players.some((p) => p.platz !== null)) throw new Error("Platzierung nicht zurückgesetzt");
console.log("ok  Nochmal setzt alles zurück");

if ([A, B, C].some((c) => c.fehler.length)) {
  throw new Error("Fehlermeldungen: " + JSON.stringify([A, B, C].map((c) => c.fehler)));
}
console.log("\nALLES GRÜN");
Deno.exit(0);
