// Die Wertetabelle des Spiels. Steht bewusst allein in einer Datei: das ist die
// einzige Stelle, an der die Regel „was schlaegt was" festgelegt ist, und die
// einzige, die man nachrechnen koennen muss.
//
// Zwei Wuerfel, gelesen als zweistellige Zahl mit der groesseren Augenzahl
// vorne. 5 und 3 sind also 53, nicht 35. Daraus ergeben sich drei Gruppen:
//
//   1. gemischte Wuerfe   31 … 65   – aufsteigend nach ihrem Zahlenwert
//   2. Paesche            11 … 66   – schlagen jeden gemischten Wurf
//   3. Maexchen           21        – schlaegt alles, auch die Paesche
//
// Dass ausgerechnet die *kleinste* Zahl die hoechste ist, ist der ganze Witz
// des Spiels: 21 laesst sich nicht ueberbieten, nur anzweifeln.

/** Aufsteigend. Der Index in dieser Liste ist der Rang. */
export const RANGFOLGE = [
  31, 32, 41, 42, 43, 51, 52, 53, 54, 61, 62, 63, 64, 65,
  11, 22, 33, 44, 55, 66,
  21,
];

const RANG = new Map(RANGFOLGE.map((w, i) => [w, i]));

/** Zwei Augenzahlen zum Wurfwert. */
export function wert(a, b) {
  const hoch = Math.max(a, b);
  const tief = Math.min(a, b);
  return hoch * 10 + tief;
}

/** Rang eines Wurfwerts, -1 fuer alles, was es nicht gibt. */
export const rang = (w) => RANG.get(w) ?? -1;

export const istWert = (w) => RANG.has(w);

export const istMaexchen = (w) => w === 21;

export const istPasch = (w) => w % 11 === 0 && w !== 21;

/** Zwei zufaellige Wuerfel. */
export function wuerfeln() {
  const a = 1 + Math.floor(Math.random() * 6);
  const b = 1 + Math.floor(Math.random() * 6);
  return { a, b, wert: wert(a, b) };
}

/**
 * Alle Werte, die eine Ansage ueberbieten. `null` heisst: es gab noch keine
 * Ansage, dann ist alles erlaubt.
 *
 * Der Server schickt diese Liste an den Client, statt sie dort noch einmal
 * herzuleiten – so kann die Ansagetastatur gar keine ungueltige Zahl anbieten.
 */
export function moeglicheAnsagen(vorher) {
  if (vorher == null) return [...RANGFOLGE];
  const r = rang(vorher);
  return RANGFOLGE.filter((w) => rang(w) > r);
}

/** „65" → „Sechs–Fuenf", fuer Vorlesetexte und die Auflösung. */
export function nenne(w) {
  if (w === 21) return "Mäxchen";
  if (istPasch(w)) return `Doppel-${Math.floor(w / 10)}`;
  return `${Math.floor(w / 10)} – ${w % 10}`;
}
