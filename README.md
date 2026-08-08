# Mäxchen 🎲

Das Würfelspiel, bei dem gewürfelt wird, damit man lügen kann. Zwei Würfel
unter dem Becher, nur du siehst sie, und dann sagst du an, was du angeblich
hast – höher als der vor dir. Der Nächste glaubt es oder deckt auf. Eine Seite
verliert dabei immer ein Leben.

Läuft auf **Deno**, ohne eine einzige externe Abhängigkeit. Kein Build-Schritt,
kein `node_modules`, ein Prozess.

---

## Starten

```bash
deno task dev          # http://localhost:8075/
PORT=9000 deno task dev
deno task check        # Typprüfung
deno task probe        # spielt eine ganze Partie durch (Server muss laufen)
```

Zum Ausprobieren allein: die Seite in **mehreren Browserfenstern** öffnen. Jedes
Fenster ist ein eigener Spieler (die Sitzung hängt am `sessionStorage`, ein
zweiter Tab im selben Fenster wäre dieselbe Person).

## An den Tisch kommen

Wie bei den anderen Spielen: Name eintippen, **Raum eröffnen** oder über die
Liste bzw. den vierstelligen **Code** beitreten. Der geteilte Link mit `#CODE`
führt direkt hinein. Wer den Raum eröffnet, ist **Host** und stellt ein, wie
viele Leben gespielt werden. **Zwei bis acht** Leute.

## Eine Runde

1. Wer am Zug ist, drückt **„Becher schütteln"**. Zwei Würfel fallen – und
   erscheinen **nur auf seinem Bildschirm**.
2. Er **sagt an**, was er hat. Die Ansage muss die vorherige überbieten; ob sie
   zum eigenen Wurf passt, ist seine Sache. Die Tastatur zeigt nur Werte, die
   tatsächlich überbieten, und färbt grün, was der eigene Wurf deckt.
3. Der Nächste hat zwei Möglichkeiten:
   - **„Ich glaube"** – dann schüttelt er selbst und muss noch höher ansagen.
   - **„Ich glaub's nicht"** – dann wird aufgedeckt.
4. **Aufgedeckt wird abgerechnet.** War der Wurf mindestens so hoch wie die
   Ansage, hatte der Ansager recht und der Zweifler verliert ein Leben. War er
   niedriger, war es gelogen und der Ansager verliert eins.
5. Wer verloren hat, **fängt die neue Runde an** – mit leerem Becher und ohne
   liegende Ansage.

Bei null Leben ist man raus. Der Letzte am Tisch gewinnt.

## Die Rangfolge

Zwei Würfel, gelesen als zweistellige Zahl mit der größeren Augenzahl vorne.
5 und 3 sind also **53**, nicht 35. Daraus ergeben sich drei Gruppen:

| Gruppe | Werte | |
|---|---|---|
| gemischte Würfe | 31 · 32 · 41 · 42 · 43 · 51 · 52 · 53 · 54 · 61 · 62 · 63 · 64 · 65 | aufsteigend |
| Päsche | 11 · 22 · 33 · 44 · 55 · 66 | schlagen jeden gemischten Wurf |
| **Mäxchen** | **21** | schlägt alles |

Dass ausgerechnet die kleinste Zahl die höchste ist, ist der ganze Witz des
Spiels: **21 lässt sich nicht überbieten, nur anzweifeln.** Nach einem
angesagten Mäxchen bietet der Server dem Nächsten gar kein „Ich glaube" mehr an
– es gäbe nichts, was er ansagen könnte. Und wer ein echtes Mäxchen anzweifelt,
zahlt **zwei Leben** statt einem. Genau das macht die Ansage überhaupt erst
spielbar.

Die ganze Tabelle steht an **einer** Stelle: `wuerfel.js`. Der Client bekommt
vom Server fertige Ansagemöglichkeiten samt Beschriftung und kennt die
Rangfolge selbst gar nicht – so kann es keine zweite, abweichende Fassung
geben.

## Warum der Wurf beim Server bleibt

Das ganze Spiel hängt daran, dass niemand den Wurf des anderen sieht. Deshalb
würfelt der **Server**, nicht der Browser, und schickt das Ergebnis
ausschließlich an die Person, die gerade den Becher hat. Erst beim Aufdecken
geht es an alle. Ein Blick in die Entwicklerwerkzeuge des Nachbarn bringt
nichts – dort ist der fremde Wurf nie angekommen.

`probe.js` prüft genau das mit drei echten Verbindungen nach: nach jedem
Schütteln muss `meinWurf` bei einem Client stehen und bei den beiden anderen
`null` sein.

## Wenn jemand hängt

- **Verbindung weg:** der Platz bleibt eine Minute reserviert
  (`SEAT_GRACE_MS`). Hängt der Zug an dieser Person, wird er sofort
  weitergereicht, damit der Tisch nicht steht.
- **Aussetzen:** wer am Zug ist, darf sich selbst überspringen. Der Host darf
  fremde überspringen – aber nur, wenn sie tatsächlich weg sind.
- Eine liegende Ansage überlebt das: der Wurf dahinter liegt beim Server, nicht
  beim Browser des Ansagers. Verlässt der Ansager den Raum ganz, beginnt die
  Runde neu, statt eine Ansage ohne Gegenüber stehenzulassen.

## Dateien

| Datei | Was |
|---|---|
| `server.js` | statische Dateien, WebSocket, Räume, Zuglogik |
| `wuerfel.js` | die Wertetabelle – die einzige Stelle, an der „was schlägt was" steht |
| `bremse.js` | gemeinsames Rate-Limiting, **wortgleich in allen Spielen** |
| `probe.js` | spielt eine Partie mit drei Clients durch und prüft die Regeln |
| `public/index.html` | alle vier Bildschirme plus die Hilfe |
| `public/style.css` | oben der gemeinsame Lobby-Block, darunter das Eigene |
| `public/app.js` | Verbindung, Warteraum, Zugschleife, Aufdeckung |

`bremse.js` und der CSS-Block bis `══ Gemeinsame Lobby-Basis ══ Ende ══` sind in
allen Spielen identisch und werden **von Hand** synchron gehalten. Wer dort
etwas ändert, ändert es überall.

## Betrieb

Port **8075**, gebunden auf `127.0.0.1`, davor Apache als Reverse Proxy unter
`/maexchen/`. Dienst: `maexchen.service` (systemd, läuft als `www-data`).

```bash
systemctl status maexchen
journalctl -u maexchen -f
```

Der Zustand liegt vollständig im RAM. Ein Neustart wirft alle laufenden Partien
weg – das ist gewollt, es gibt nichts zu sichern.
