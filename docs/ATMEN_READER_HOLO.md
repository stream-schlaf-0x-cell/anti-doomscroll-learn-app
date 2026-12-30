# Vom Fundstück zum eigenen Gedanken

Atmen übernimmt die Suche. Der Reader hilft bei der Entscheidung, welche Texte sich lohnen. In HOLO bleiben ausgewählte Passagen mit den eigenen Gedanken verbunden.

## Heute ausprobieren

1. Im Stream einen längeren Beitrag öffnen. Über das Infozeichen auf der Karte lässt sich vorher ansehen, was für die Empfehlung sprach.
2. Unter der Lesefassung im Web-Reader **Für HOLO laden · Markdown** wählen. Der Export enthält den verfügbaren Text, Titel, Autor oder Publikation und die Quellenlinks. Auszüge, Synthesen und erkennbare Kürzungen sind gekennzeichnet.
3. In HOLO unter **Bibliothek → Datei öffnen** die Markdown-Datei auswählen und **Buch öffnen** wählen.
4. Eine Passage auswählen und mit **Für Life merken** festhalten. Eine mögliche Frage für die eigene Notiz ist „Welche meiner bisherigen Annahmen müsste ich ändern, wenn das stimmt?“

Die Übergabe läuft über eine lokale Datei. Mit ihr gehen keine Atmen-Notizen, Stimmen, Leseverläufe oder Zugangsdaten an HOLO. Identischer Text mit identischen Metadaten ergibt dieselbe Datei. Eine geänderte Lesefassung kann in HOLO ein eigenes Dokument werden. Kurze Quellenhinweise, reine Bildkarten und Videos bleiben in Atmen.

## Sinnvolle nächste Verbindung

Ein nächster Schritt wäre ein gezielter Rückweg für **eine** markierte Passage. HOLO könnte auf Wunsch Zitat, eigenen Gedanken, Absatznummer und Original-URL als Markdown ausgeben. Atmen könnte anhand der URL den ursprünglichen Beitrag zuordnen und beides als persönliche Notiz anzeigen. Gibt es mehrere Fassungen, sollte vor dem Verknüpfen die konkrete Stelle sichtbar sein.

Für die Empfehlung zählt dabei die Absicht. „Für Life merken“ kann ebenso ein Einwand sein wie Zustimmung. Erst ein ausdrückliches „Mehr davon“ in Atmen sollte die entsprechende Stimme abgeben. Ein automatischer Abgleich der beiden Bibliotheken ist dafür unnötig.

## Verhalten des Streams

- Die bestehende Einstellung für die Mischung bestimmt, wie stark Atmen neue Themen und herausfordernde Perspektiven bevorzugt. In der Standardmischung dienen 40 Prozent als Richtwert. Zur Annäherung betrachtet Atmen die drei häufigsten Themen unter den 30 am höchsten bewerteten Kandidaten. Ein Themenwechsel allein belegt keine inhaltliche Gegenposition.
- Im Abstand von sechs Karten sucht der Stream zusätzlich nach einem gut bewerteten oder substanziellen ungesehenen Beitrag mit anderem Thema und möglichst anderer Quelle. Bei fehlender Auswahl bleibt die Reihenfolge erhalten. Manuelle Platzierungen und die Quarantäne bereits gesehener Beiträge bleiben erhalten.
- Zeitwahl, konkrete Bezüge zwischen Interessen, aktuelle KI-Entwicklungen und Hinweise auf praktische Anwendung beeinflussen den Einstieg. Die Erkennung arbeitet mit Textmerkmalen aus Titel und Vorspann. Sie kann eine Quelle oder eine Behauptung weder bestätigen noch widerlegen.
- Das Infozeichen erklärt Signale des Beitrags. Das Kompasszeichen kennzeichnet eine gezielte Entdeckung. Die endgültige Reihenfolge berücksichtigt zusätzlich Abstände zwischen Quellen, Themen und Formaten.
- Die Web-App nutzt die Sichtbarkeit der Karten im Scrollbereich, die native Liste ihre Sichtbarkeitsmeldungen. Wo beides fehlt, bleibt eine Schätzung möglich. Der Reader pausiert die Zeitmessung, wenn die App in den Hintergrund wechselt.

## Lokale Prüfung

Mit `node --import tsx scripts/benchmark-feed.ts` lassen sich beide öffentlichen Feed-Dateien offline auswerten. Pro Schritt zählen die mittleren Werte aus sieben Durchläufen nach zwei Aufwärmrunden. Für die Aktualität gilt ein fester Abstand von vier Stunden zum jeweiligen Feed-Zeitstempel. Ein Versionsvergleich benötigt dieselben Dateien, dasselbe Gerät und dieselbe Node-Version. Die Messung erfasst weder Netzabruf noch Darstellung im Browser.

Die zugehörigen Regressionstests laufen mit `node --import tsx --test tests/readingDiscovery.test.ts`. Die vollständige Prüfung umfasst zusätzlich `npm test`, `npm run typecheck`, `npm run lint` und den Expo-Webexport.
