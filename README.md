# Familyboard Pantry Card

Lovelace-Karte für die Vorrats-/Lagerverwaltung: Barcode scannen, Bestand
durchsuchen, Lagerort-Barcodes verwalten — gedacht für ein wandmontiertes
Tablet mit einem Bluetooth-Handscanner (agiert als Tastatur, kein
spezieller Treiber nötig).

Diese Karte ist der reine Anzeige-Layer. Die eigentliche Logik (Grocy-
Anbindung, Lagerort-Barcode-Zuordnung, Datenabruf) übernimmt die
zugehörige Python-Integration:
👉 **[familyboard-pantry-ha](https://github.com/GoDigitalizeMe/familyboard-pantry-ha)**
– dort zuerst installieren und einrichten, bevor diese Karte einen
gültigen `entity`-Wert zur Auswahl hat.

## Funktionen

Drei Modi über die Tabs im Kopfbereich:

- **📷 Scannen** (Standard): Barcode eines Lagerorts scannen, um ihn als
  „aktiven Standort" zu setzen, dann Produktbarcodes scannen, um Bestand
  dort einzubuchen (Menge + optionales MHD). Unbekannte Produktbarcodes
  öffnen einen Schnellanlage-Dialog (mit optionalem
  OpenFoodFacts-Datenabruf), der direkt ins Einbuchen übergeht.
- **📦 Bestand**: aktueller Grocy-Bestand, nach Lagerort filterbar,
  bald ablaufende/überfällige Einträge farblich hervorgehoben.
- **🏷️ Verwalten**: neue Lagerort-Barcodes registrieren (unbekannten
  Barcode scannen → Grocy-Lagerort zuweisen → benennen) sowie bestehende
  Zuordnungen löschen.

Der aktive Lagerort im Scan-Modus wird lokal im Browser des jeweiligen
Tablets gemerkt (nicht geräteübergreifend synchronisiert) — jedes Tablet
mit eigenem Scanner behält so seinen eigenen Kontext.

## Installation über HACS

1. HACS → Dashboard (bzw. Frontend/Plugin, je nach HACS-Version) →
   benutzerdefiniertes Repository hinzufügen:
   `https://github.com/GoDigitalizeMe/familyboard-pantry-card`, Typ
   **Dashboard** (ältere HACS-Versionen: **Plugin**).
2. „Familyboard Pantry Card" in der Liste öffnen und herunterladen.
3. Home Assistant Frontend neu laden (harter Browser-Reload reicht i. d. R.).

## Manuelle Installation

1. `dist/familyboard-pantry-card.js` nach
   `config/www/familyboard-pantry-card.js` kopieren.
2. Einstellungen → Dashboards → Ressourcen → Ressource hinzufügen:
   URL `/local/familyboard-pantry-card.js`, Typ „JavaScript-Modul".

## Verwendung

Dashboard bearbeiten → Karte hinzufügen → „Familyboard Pantry Card"
(visueller Editor) oder manuell per YAML:

```yaml
type: custom:familyboard-pantry-card
entity: sensor.vorratskammer_vorrat   # Sensor der familyboard_pantry-Integration
title: Vorrat
language: de
```

| Option | Standard | Beschreibung |
| --- | --- | --- |
| `entity` | *(erforderlich)* | Sensor-Entity der Familyboard-Pantry-Integration |
| `title` | „Vorrat" | Überschrift der Karte |
| `language` | `de` | Sprache für Datumsformate (`de`/`en`) |
