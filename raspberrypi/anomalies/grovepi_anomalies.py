#!/usr/bin/env python3
"""Détection d'anomalies dans le journal des événements du plugin homebridge-grovepi.

Programme indépendant du plugin : il ne fait que LIRE grovepi-events.log (et ses
fichiers tournés .1, .2...). Il n'utilise que la bibliothèque standard de
Python (3.11 ou plus récent), rien à installer.

1. Ingestion : chaque nouvelle ligne du journal est rangée dans une base SQLite
   (tables evenements, mesures, etats). La lecture reprend là où elle s'était
   arrêtée ; relire un fichier déjà lu ne crée pas de doublon.
2. Détection : les règles ci-dessous sont recalculées sur les dernières heures
   (fenetre_heures) et les anomalies sont rangées dans la table anomalies.
3. Les nouvelles anomalies sont écrites sur la sortie standard (journalctl) et,
   si elle est configurée, passées à une commande de notification.

Règles (toutes réglables, voir grovepi-anomalies.toml.example) :

- hausse_poele_eteint       : la température monte alors que le poêle est éteint
                              (passé le délai d'inertie après l'arrêt).
- pas_de_hausse_poele_allume: le poêle est allumé depuis un moment et la
                              température n'a pas monté.
- pente_inhabituelle        : analyse statistique ; la vitesse de variation de
                              la température est très loin de ce qui est
                              habituel pour cet état du poêle (score robuste
                              médiane / écart absolu médian sur l'historique).
- mesure_aberrante          : saut de température impossible entre deux mesures
                              (capteur défaillant, faux contact).
- journal_silencieux        : plus aucune mesure de température alors que le
                              plugin n'a pas été arrêté (Homebridge bloqué,
                              Raspberry Pi planté).
- erreur                    : lignes ERREUR du plugin (relais qui ne suit pas...).
- i2c_instable              : rafale de commandes I2C perdues (les échecs rattrapés sont ignorés).
- alerte_plugin             : lignes ALERTE écrites par le plugin lui-même.

La base est lue par Grafana (tableau de bord fourni) ; la commande `rapport`
affiche les anomalies en texte.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import os
import re
import sqlite3
import statistics
import subprocess
import sys
import time
import tomllib
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

VERSION = '1.0.0'

DEFAULTS = {
    'journal': '/var/lib/homebridge/grovepi-events.log',
    'base': '/var/lib/grovepi-anomalies/anomalies.db',
    'intervalle': 60,             # secondes entre deux analyses (commande suivre)
    'fenetre_heures': 48,         # anomalies recalculées sur ces dernières heures
    'conservation_jours': 365,    # événements et mesures plus anciens supprimés (0 = jamais)
    'commande_notification': '',  # commande lancée pour chaque nouvelle anomalie
    'hausse_poele_eteint': {
        'actif': True,
        'delai_apres_arret': 60,  # min : inertie du poêle après l'arrêt, ignorée
        'fenetre': 45,            # min : la hausse est mesurée sur cette durée
        'seuil': 0.5,             # °C : hausse rapide
        'hausse_totale': 1.0,     # °C : hausse lente depuis le plus bas de l'arrêt (0 = pas de contrôle)
    },
    'pas_de_hausse_poele_allume': {
        'actif': True,
        'delai': 45,              # min après le démarrage
        'seuil': 0.3,             # °C de hausse minimale attendue
    },
    'pente_inhabituelle': {
        'actif': True,
        'fenetre': 30,            # min : pente calculée sur cette durée
        'score': 5.0,             # écart à la médiane, en écarts absolus médians normalisés
        'historique_jours': 30,
        'minimum_mesures': 288,   # un jour de mesures toutes les 5 min
        'echelle_min': 0.3,       # °C/h : évite des scores énormes sur un historique très régulier
    },
    'mesure_aberrante': {
        'actif': True,
        'saut': 3.0,              # °C entre deux mesures
        'ecart_max': 15,          # min : seulement entre deux mesures proches
    },
    'journal_silencieux': {
        'actif': True,
        'minutes': 20,            # au minimum ; 3 intervalles de mesure sinon
    },
    'erreur': {'actif': True},
    'i2c_instable': {
        'actif': True,
        'nombre': 5,
        'fenetre': 10,            # min
    },
    'alerte_plugin': {'actif': True},
}

GRAVITE = {
    'hausse_poele_eteint': 'alerte',
    'pas_de_hausse_poele_allume': 'alerte',
    'pente_inhabituelle': 'attention',
    'mesure_aberrante': 'attention',
    'journal_silencieux': 'alerte',
    'erreur': 'alerte',
    'i2c_instable': 'attention',
    'alerte_plugin': 'alerte',
}

LIBELLE = {
    'hausse_poele_eteint': 'Hausse de température, poêle éteint',
    'pas_de_hausse_poele_allume': 'Pas de hausse, poêle allumé',
    'pente_inhabituelle': 'Variation de température inhabituelle',
    'mesure_aberrante': 'Mesure aberrante',
    'journal_silencieux': 'Plus de mesures',
    'erreur': 'Erreur du plugin',
    'i2c_instable': 'Liaison I2C instable',
    'alerte_plugin': 'Alerte du plugin',
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS evenements (
  id INTEGER PRIMARY KEY,
  ts REAL NOT NULL,
  categorie TEXT NOT NULL,
  sujet TEXT,
  message TEXT NOT NULL,
  ligne TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS evenements_ts ON evenements (ts);
CREATE INDEX IF NOT EXISTS evenements_categorie ON evenements (categorie, ts);
CREATE TABLE IF NOT EXISTS mesures (
  ts REAL NOT NULL,
  nom TEXT NOT NULL,
  temperature REAL,
  consigne REAL,
  hysteresis REAL,
  thermostat INTEGER,
  chauffe INTEGER,
  suppose INTEGER,
  humidite REAL,
  PRIMARY KEY (nom, ts)
);
CREATE INDEX IF NOT EXISTS mesures_ts ON mesures (ts);
CREATE TABLE IF NOT EXISTS etats (
  ts REAL NOT NULL,
  nom TEXT NOT NULL,
  chauffe INTEGER NOT NULL,
  origine TEXT NOT NULL,
  PRIMARY KEY (nom, ts)
);
CREATE TABLE IF NOT EXISTS anomalies (
  id INTEGER PRIMARY KEY,
  regle TEXT NOT NULL,
  libelle TEXT NOT NULL,
  nom TEXT NOT NULL,
  debut REAL NOT NULL,
  fin REAL NOT NULL,
  gravite TEXT NOT NULL,
  valeur REAL,
  nombre INTEGER NOT NULL,
  message TEXT NOT NULL,
  detectee_le REAL NOT NULL,
  UNIQUE (regle, nom, debut)
);
CREATE INDEX IF NOT EXISTS anomalies_fin ON anomalies (fin);
CREATE TABLE IF NOT EXISTS sources (
  cle TEXT PRIMARY KEY,
  fichier TEXT NOT NULL,
  position INTEGER NOT NULL,
  vu_le REAL NOT NULL
);
"""

# ---------------------------------------------------------------- lecture des lignes

LIGNE_RE = re.compile(
    r'^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?) ([+-]\d{2}:\d{2}) (\S+) +(.*)$')
NOMBRE = r'-?\d+(?:\.\d+)?'
TEMP_RE = re.compile(
    rf'^(?:(?P<temp>{NOMBRE}) °C|température inconnue), consigne (?P<consigne>{NOMBRE}) °C '
    rf'±(?P<hyst>{NOMBRE}), thermostat (?P<on>marche|arrêt), chauffe (?P<chauffe>oui|non)'
    rf'(?P<suppose> \(supposé\))?(?:, humidité (?P<hum>{NOMBRE}) %)?')
CHAUFFE_RE = re.compile(r'chauffe (oui|non)')


def horodatage(date: str, decalage: str) -> float:
    return datetime.fromisoformat(f'{date}{decalage}').timestamp()


@dataclass
class Ligne:
    ts: float
    categorie: str
    sujet: str | None
    message: str
    brute: str


def lire_ligne(brute: str) -> Ligne | None:
    m = LIGNE_RE.match(brute.rstrip('\n'))
    if not m:
        return None
    try:
        ts = horodatage(m.group(1), m.group(2))
    except ValueError:
        return None
    reste = m.group(4)
    sujet, sep, message = reste.partition(' : ')
    if not sep:
        sujet, message = None, reste
    return Ligne(ts, m.group(3), sujet, message, brute.rstrip('\n'))


def changement_chauffe(ligne: Ligne) -> int | None:
    """Etat du poêle annoncé par une ligne (1 allumé, 0 éteint), ou None."""
    msg = ligne.message
    if ligne.categorie == 'DECISION':
        if msg.startswith('DÉMARRER le chauffage'):
            return 1
        if msg.startswith('ARRÊTER le chauffage'):
            return 0
        if msg.startswith('relais remis à marche'):
            return 1
        if msg.startswith('relais remis à arrêt'):
            return 0
    elif ligne.categorie == 'DEMANDE' and msg.startswith('resynchro'):
        if 'supposé en marche' in msg:
            return 1
        if "supposé à l'arrêt" in msg:
            return 0
    elif ligne.categorie == 'DEMARRAGE' and msg.startswith('état restauré'):
        m = CHAUFFE_RE.search(msg)
        if m:
            return 1 if m.group(1) == 'oui' else 0
    return None


def nombre(texte):
    return float(texte) if texte is not None else None


class Base:
    def __init__(self, chemin: str | Path):
        Path(chemin).parent.mkdir(parents=True, exist_ok=True)
        self.cx = sqlite3.connect(chemin, timeout=30)
        # Mode DELETE (pas WAL) : Grafana peut lire la base sans droit d'écriture
        # sur son dossier.
        self.cx.execute('PRAGMA journal_mode=DELETE')
        self.cx.executescript(SCHEMA)
        try:
            os.chmod(chemin, 0o644)
        except OSError:
            pass

    def close(self):
        self.cx.close()

    # -------------------------------------------------------------- ingestion

    def dernier_etat(self, nom: str, ts: float):
        row = self.cx.execute(
            'SELECT chauffe FROM etats WHERE nom = ? AND ts <= ? ORDER BY ts DESC LIMIT 1', (nom, ts)).fetchone()
        return row[0] if row else None

    def ajouter_ligne(self, ligne: Ligne) -> bool:
        cur = self.cx.execute(
            'INSERT OR IGNORE INTO evenements (ts, categorie, sujet, message, ligne) VALUES (?, ?, ?, ?, ?)',
            (ligne.ts, ligne.categorie, ligne.sujet, ligne.message, ligne.brute))
        if cur.rowcount == 0:
            return False
        nom = ligne.sujet
        if nom is None:
            return True
        chauffe = changement_chauffe(ligne)
        origine = ligne.categorie
        if ligne.categorie == 'TEMP':
            m = TEMP_RE.match(ligne.message)
            if m:
                chauffe = 1 if m.group('chauffe') == 'oui' else 0
                self.cx.execute(
                    'INSERT OR REPLACE INTO mesures VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                    (ligne.ts, nom, nombre(m.group('temp')), nombre(m.group('consigne')),
                     nombre(m.group('hyst')), 1 if m.group('on') == 'marche' else 0, chauffe,
                     1 if m.group('suppose') else 0, nombre(m.group('hum'))))
        if chauffe is not None and self.dernier_etat(nom, ligne.ts) != chauffe:
            self.cx.execute('INSERT OR REPLACE INTO etats VALUES (?, ?, ?, ?)', (ligne.ts, nom, chauffe, origine))
        return True

    def ingerer(self, journal: str | Path) -> int:
        """Lit les lignes nouvelles du journal et de ses fichiers tournés."""
        journal = Path(journal)
        # Du plus ancien (.5) au plus récent (le journal lui-même).
        tournes = [p for p in journal.parent.glob(journal.name + '.*') if p.suffix[1:].isdigit()]
        fichiers = sorted(tournes, key=lambda p: -int(p.suffix[1:]))
        if journal.exists():
            fichiers.append(journal)
        nouvelles = 0
        for chemin in fichiers:
            nouvelles += self.ingerer_fichier(chemin)
        self.cx.commit()
        return nouvelles

    def ingerer_fichier(self, chemin: Path) -> int:
        with open(chemin, 'rb') as f:
            premiere = f.readline()
            if not premiere.endswith(b'\n'):
                return 0
            # Un fichier est reconnu par sa première ligne : il garde son identité
            # quand le plugin le renomme en .1, .2...
            cle = hashlib.sha1(premiere).hexdigest()
            row = self.cx.execute('SELECT position FROM sources WHERE cle = ?', (cle,)).fetchone()
            position = row[0] if row else 0
            taille = os.fstat(f.fileno()).st_size
            if position > taille:
                position = 0
            f.seek(position)
            nouvelles = 0
            while True:
                brute = f.readline()
                if not brute.endswith(b'\n'):
                    break  # ligne en cours d'écriture : relue la prochaine fois
                position += len(brute)
                ligne = lire_ligne(brute.decode('utf-8', errors='replace'))
                if ligne and self.ajouter_ligne(ligne):
                    nouvelles += 1
        self.cx.execute('INSERT OR REPLACE INTO sources VALUES (?, ?, ?, ?)', (cle, str(chemin), position, time.time()))
        return nouvelles

    def purger(self, jours: float, maintenant: float):
        if jours <= 0:
            return
        limite = maintenant - jours * 86400
        for table in ('evenements', 'mesures'):
            self.cx.execute(f'DELETE FROM {table} WHERE ts < ?', (limite,))
        self.cx.execute('DELETE FROM anomalies WHERE fin < ?', (limite,))
        self.cx.execute('DELETE FROM sources WHERE vu_le < ?', (maintenant - 30 * 86400,))
        self.cx.commit()


# ---------------------------------------------------------------- détection

@dataclass
class Declenchement:
    ts: float
    valeur: float
    message: str


@dataclass
class Anomalie:
    regle: str
    nom: str
    debut: float
    fin: float
    valeur: float
    nombre: int
    message: str

    @property
    def gravite(self):
        return GRAVITE[self.regle]


def grouper(regle: str, nom: str, declenchements: list[Declenchement], ecart: float) -> list[Anomalie]:
    """Réunit en une anomalie les déclenchements séparés de moins de `ecart` secondes.
    Le message retenu est celui du déclenchement le plus fort."""
    groupes: list[Anomalie] = []
    for d in sorted(declenchements, key=lambda d: d.ts):
        g = groupes[-1] if groupes else None
        if g and d.ts - g.fin <= ecart:
            g.fin = d.ts
            g.nombre += 1
            if abs(d.valeur) > abs(g.valeur):
                g.valeur, g.message = d.valeur, d.message
        else:
            groupes.append(Anomalie(regle, nom, d.ts, d.ts, d.valeur, 1, d.message))
    return groupes


def duree(secondes: float) -> str:
    minutes = round(secondes / 60)
    if minutes < 60:
        return f'{minutes} min'
    if minutes < 48 * 60:
        return f'{minutes // 60} h {minutes % 60:02d}'
    return f'{minutes // 1440} j {minutes % 1440 // 60} h'


def signe(x: float, unite='°C') -> str:
    return f'{"+" if x >= 0 else ""}{x:.1f} {unite}'


def heure(ts: float) -> str:
    return datetime.fromtimestamp(ts).strftime('%d/%m %H:%M')


@dataclass
class Mesure:
    ts: float
    temperature: float | None
    chauffe: int
    depuis: float  # début de l'état de chauffe en cours


@dataclass
class Detecteur:
    cx: sqlite3.Connection
    reglages: dict
    maintenant: float
    debut: float                # début de la fenêtre recalculée
    contexte: float = 86400     # secondes lues avant la fenêtre
    trouvees: list = field(default_factory=list)

    def regle(self, nom):
        return self.reglages[nom]

    def actif(self, nom):
        return self.reglages[nom].get('actif', True)

    # ----------------------------------------------------------- données

    def thermostats(self):
        return [r[0] for r in self.cx.execute(
            'SELECT DISTINCT nom FROM mesures WHERE ts >= ?', (self.debut - self.contexte,))]

    def serie(self, nom, depuis) -> list[Mesure]:
        etats = self.cx.execute(
            'SELECT ts, chauffe FROM etats WHERE nom = ? AND ts >= COALESCE('
            '(SELECT MAX(ts) FROM etats WHERE nom = ? AND ts < ?), ?) ORDER BY ts',
            (nom, nom, depuis, depuis)).fetchall()
        lignes = self.cx.execute(
            'SELECT ts, temperature, chauffe FROM mesures WHERE nom = ? AND ts >= ? ORDER BY ts',
            (nom, depuis)).fetchall()
        serie, i, debut_etat = [], 0, None
        for ts, temperature, chauffe in lignes:
            while i < len(etats) and etats[i][0] <= ts:
                debut_etat = etats[i][0]
                i += 1
            serie.append(Mesure(ts, temperature, chauffe, debut_etat if debut_etat is not None else ts))
        return serie

    def periodes(self, nom, depuis):
        """(début, fin ou None, chauffe) des états du poêle depuis `depuis`."""
        etats = self.cx.execute(
            'SELECT ts, chauffe FROM etats WHERE nom = ? AND ts >= ? ORDER BY ts', (nom, depuis)).fetchall()
        return [(ts, etats[k + 1][0] if k + 1 < len(etats) else None, c) for k, (ts, c) in enumerate(etats)]

    # ----------------------------------------------------------- règles

    @staticmethod
    def lisser(serie):
        """Médiane des 3 dernières mesures du même état du poêle : un capteur qui
        hésite entre deux valeurs (DHT11 au degré près) ne fait pas une hausse."""
        lisse = {}
        for k, m in enumerate(serie):
            if m.temperature is None:
                continue
            pts = [p.temperature for p in serie[max(0, k - 2):k + 1] if p.temperature is not None and p.depuis == m.depuis]
            lisse[m.ts] = statistics.median(pts)
        return lisse

    def hausse_poele_eteint(self, nom, serie):
        """Deux façons de repérer un réchauffement alors que le poêle est éteint, passé son
        inertie : une hausse rapide (`seuil` en `fenetre`), ou une hausse lente mais continue
        (`hausse_totale` depuis le point le plus bas de la période d'arrêt). Un poêle éteint
        ne peut que laisser la pièce refroidir."""
        r = self.regle('hausse_poele_eteint')
        delai, fenetre, seuil = r['delai_apres_arret'] * 60, r['fenetre'] * 60, r['seuil']
        totale = r['hausse_totale']
        lisse = self.lisser(serie)
        plus_bas = {}  # début de la période d'arrêt -> mesure la plus basse depuis la fin de l'inertie
        decl = []
        for k, m in enumerate(serie):
            if m.chauffe != 0 or m.temperature is None or m.ts - m.depuis < delai:
                continue
            bas_periode = plus_bas.get(m.depuis)
            if bas_periode is None or lisse[m.ts] < lisse[bas_periode.ts]:
                plus_bas[m.depuis] = m
            debut = max(m.depuis + delai, m.ts - fenetre)
            avant = [p for p in serie[:k] if p.ts >= debut and p.depuis == m.depuis and p.temperature is not None]
            candidats = []
            if avant:
                bas = min(avant, key=lambda p: lisse[p.ts])
                if lisse[m.ts] - lisse[bas.ts] >= seuil:
                    candidats.append(bas)
            if bas_periode is not None and totale > 0 and lisse[m.ts] - lisse[bas_periode.ts] >= totale:
                candidats.append(bas_periode)
            if not candidats:
                continue
            bas = min(candidats, key=lambda p: lisse[p.ts] - (p.ts - m.ts) * 1e-9)
            hausse = lisse[m.ts] - lisse[bas.ts]
            decl.append(Declenchement(m.ts, hausse, (
                f'{nom} : la température monte de {signe(hausse)} en {duree(m.ts - bas.ts)} '
                f'({lisse[bas.ts]:g} → {lisse[m.ts]:g} °C) alors que le poêle est éteint depuis '
                f'{duree(m.ts - m.depuis)} (arrêt à {heure(m.depuis)}). Poêle resté allumé (appui non pris '
                'en compte, contact de relais collé, état supposé faux : utiliser la resynchro), ou autre '
                'source de chaleur (soleil, autre chauffage, cuisine) ?')))
        return grouper('hausse_poele_eteint', nom, decl, max(fenetre, 1800))

    def pas_de_hausse_poele_allume(self, nom, serie):
        r = self.regle('pas_de_hausse_poele_allume')
        delai, seuil = r['delai'] * 60, r['seuil']
        trouvees = []
        for debut, fin, chauffe in self.periodes(nom, self.debut - self.contexte):
            if chauffe != 1:
                continue
            avant = [m for m in serie if debut - 900 <= m.ts <= debut + 60 and m.temperature is not None]
            if not avant:
                avant = [m for m in serie if debut < m.ts <= debut + 600 and m.temperature is not None][:1]
            if not avant:
                continue
            depart = avant[-1]
            apres = [m for m in serie if m.ts >= debut + delai and (fin is None or m.ts < fin)
                     and m.temperature is not None]
            if not apres:
                continue
            controle = apres[0]
            pendant = [m.temperature for m in serie if depart.ts < m.ts <= controle.ts and m.temperature is not None]
            hausse = max(pendant) - depart.temperature
            if hausse < seuil:
                trouvees.append(Anomalie('pas_de_hausse_poele_allume', nom, controle.ts, controle.ts, hausse, 1, (
                    f'{nom} : seulement {signe(hausse)} en {duree(controle.ts - debut)} depuis l\'allumage '
                    f'du poêle à {heure(debut)} ({depart.temperature} → {controle.temperature} °C). '
                    'Voir dans le journal si le relais a bien été commandé (RELAIS ... ok), puis le poêle '
                    '(allumage, granulés, code erreur).')))
        return trouvees

    def pentes(self, serie, fenetre):
        """Pente (°C/h) par moindres carrés sur `fenetre` secondes, même état du poêle."""
        resultat, j = [], 0
        for k, m in enumerate(serie):
            if m.temperature is None:
                continue
            while serie[j].ts < m.ts - fenetre:
                j += 1
            pts = [p for p in serie[j:k + 1] if p.temperature is not None and p.depuis == m.depuis]
            if len(pts) < 4 or pts[-1].ts - pts[0].ts < fenetre * 2 / 3:
                continue
            mx = sum(p.ts for p in pts) / len(pts)
            my = sum(p.temperature for p in pts) / len(pts)
            sxx = sum((p.ts - mx) ** 2 for p in pts)
            if sxx == 0:
                continue
            pente = sum((p.ts - mx) * (p.temperature - my) for p in pts) / sxx * 3600
            resultat.append((m, pente))
        return resultat

    def pente_inhabituelle(self, nom):
        r = self.regle('pente_inhabituelle')
        fenetre = r['fenetre'] * 60
        histo = self.serie(nom, self.maintenant - r['historique_jours'] * 86400)
        pentes = self.pentes(histo, fenetre)
        # Pas du capteur (0.1 °C pour un DHT22, 1 °C pour un DHT11) : une seule marche
        # de ce pas sur la fenêtre ne doit pas suffire à faire une anomalie.
        ecarts = {round(abs(b.temperature - a.temperature), 2) for a, b in zip(histo, histo[1:])
                  if a.temperature is not None and b.temperature is not None}
        resolution = min((e for e in ecarts if e > 0), default=0.1)
        plancher = max(r['echelle_min'], resolution / (fenetre / 3600))
        decl = []
        for chauffe in (0, 1):
            valeurs = [p for m, p in pentes if m.chauffe == chauffe]
            if len(valeurs) < r['minimum_mesures']:
                continue
            med = statistics.median(valeurs)
            mad = statistics.median(abs(v - med) for v in valeurs)
            echelle = max(1.4826 * mad, plancher)
            etat = 'allumé' if chauffe else 'éteint'
            for m, p in pentes:
                if m.chauffe != chauffe or m.ts < self.debut - self.contexte:
                    continue
                score = (p - med) / echelle
                if abs(score) >= r['score']:
                    sens = 'monte' if p > med else 'baisse'
                    decl.append(Declenchement(m.ts, score, (
                        f'{nom} : la température {sens} de {signe(p, "°C/h")} alors que le poêle est {etat} ; '
                        f'd\'habitude dans cet état : {signe(med, "°C/h")} (± {echelle:.1f}), '
                        f'score {score:+.1f}. '
                        + ('Fenêtre ouverte, poêle en défaut ou éteint pour de bon ?' if chauffe and p < med else
                           'Poêle resté allumé, ou autre source de chaleur ?' if not chauffe and p > med else
                           'Changement inhabituel : capteur déplacé, porte ou fenêtre ouverte ?'))))
        return grouper('pente_inhabituelle', nom, decl, 1800)

    def mesure_aberrante(self, nom, serie):
        r = self.regle('mesure_aberrante')
        decl = []
        valides = [m for m in serie if m.temperature is not None]
        for a, b in zip(valides, valides[1:]):
            saut = b.temperature - a.temperature
            if b.ts - a.ts <= r['ecart_max'] * 60 and abs(saut) >= r['saut']:
                decl.append(Declenchement(b.ts, saut, (
                    f'{nom} : saut de {signe(saut)} en {duree(b.ts - a.ts)} ({a.temperature} → {b.temperature} °C) : '
                    'impossible pour une pièce, capteur défaillant ou mal branché ?')))
        return grouper('mesure_aberrante', nom, decl, 1800)

    def journal_silencieux(self, nom, serie):
        r = self.regle('journal_silencieux')
        if len(serie) < 3:
            return []
        ecarts = [b.ts - a.ts for a, b in zip(serie, serie[1:])]
        limite = max(r['minutes'] * 60, 3 * statistics.median(ecarts))
        trouvees = []
        bornes = [(a.ts, b.ts) for a, b in zip(serie, serie[1:])] + [(serie[-1].ts, self.maintenant)]
        for a, b in bornes:
            if b - a <= limite:
                continue
            arrets = self.cx.execute(
                "SELECT COUNT(*) FROM evenements WHERE ts > ? AND ts < ? AND categorie IN ('ARRET', 'DEMARRAGE')",
                (a, b)).fetchone()[0]
            if arrets:
                continue  # arrêt propre, ou redémarrage (le plugin signale lui-même un arrêt brutal)
            en_cours = b == self.maintenant
            trouvees.append(Anomalie('journal_silencieux', nom, a, b, (b - a) / 60, 1, (
                f'{nom} : aucune mesure de température {"depuis" if en_cours else "pendant"} '
                f'{duree(b - a)} (dernière à {heure(a)}) sans arrêt du plugin. Homebridge bloqué, '
                'capteur ou Raspberry Pi planté ?')))
        return trouvees

    def evenements(self, categorie):
        return self.cx.execute(
            'SELECT ts, sujet, message FROM evenements WHERE categorie = ? AND ts >= ? ORDER BY ts',
            (categorie, self.debut - self.contexte)).fetchall()

    def erreur(self):
        par_sujet = {}
        for ts, sujet, message in self.evenements('ERREUR'):
            par_sujet.setdefault(sujet or 'plugin', []).append(
                Declenchement(ts, 1, f'{sujet} : {message}' if sujet else message))
        return [a for s, d in par_sujet.items() for a in grouper('erreur', s, d, 600)]

    def alerte_plugin(self):
        return [Anomalie('alerte_plugin', sujet or 'plugin', ts, ts, 1, 1,
                         f'{sujet} : {message}' if sujet else message)
                for ts, sujet, message in self.evenements('ALERTE')]

    def i2c_instable(self):
        r = self.regle('i2c_instable')
        fenetre = r['fenetre'] * 60
        # Une commande perdue écrit une seule ligne « commande en échec ». Les échecs d'écriture
        # rattrapés par une nouvelle tentative, et les réponses lentes, sont sans conséquence.
        lignes = [e for e in self.evenements('I2C') if 'commande en échec' in e[2]]
        decl = []
        j = 0
        for k, (ts, sujet, message) in enumerate(lignes):
            while lignes[j][0] < ts - fenetre:
                j += 1
            n = k - j + 1
            if n >= r['nombre']:
                decl.append(Declenchement(ts, n, (
                    f'{n} commandes I2C perdues en {r["fenetre"]} min (dernière : {sujet} : {message}). Câble Grove, '
                    'alimentation ou horloge I2C du Raspberry Pi (voir le README du plugin).')))
        return grouper('i2c_instable', 'GrovePi', decl, fenetre)

    # ----------------------------------------------------------- ensemble

    def detecter(self) -> list[Anomalie]:
        trouvees = []
        for nom in self.thermostats():
            serie = self.serie(nom, self.debut - self.contexte)
            if self.actif('hausse_poele_eteint'):
                trouvees += self.hausse_poele_eteint(nom, serie)
            if self.actif('pas_de_hausse_poele_allume'):
                trouvees += self.pas_de_hausse_poele_allume(nom, serie)
            if self.actif('pente_inhabituelle'):
                trouvees += self.pente_inhabituelle(nom)
            if self.actif('mesure_aberrante'):
                trouvees += self.mesure_aberrante(nom, serie)
            if self.actif('journal_silencieux'):
                trouvees += self.journal_silencieux(nom, serie)
        if self.actif('erreur'):
            trouvees += self.erreur()
        if self.actif('alerte_plugin'):
            trouvees += self.alerte_plugin()
        if self.actif('i2c_instable'):
            trouvees += self.i2c_instable()
        return [a for a in trouvees if a.fin >= self.debut]


def enregistrer(cx: sqlite3.Connection, anomalies: list[Anomalie], debut: float, maintenant: float) -> list[Anomalie]:
    """Remplace les anomalies de la fenêtre ; renvoie celles qui sont nouvelles."""
    anciennes = dict(((r, n, d), le) for r, n, d, le in cx.execute(
        'SELECT regle, nom, debut, detectee_le FROM anomalies WHERE fin >= ?', (debut,)))
    cx.execute('DELETE FROM anomalies WHERE fin >= ?', (debut,))
    nouvelles = []
    for a in anomalies:
        cle = (a.regle, a.nom, a.debut)
        if cle not in anciennes:
            nouvelles.append(a)
        cx.execute(
            'INSERT OR REPLACE INTO anomalies (regle, libelle, nom, debut, fin, gravite, valeur, nombre, message, '
            'detectee_le) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (a.regle, LIBELLE[a.regle], a.nom, a.debut, a.fin, a.gravite, a.valeur, a.nombre, a.message,
             anciennes.get(cle, maintenant)))
    cx.commit()
    return nouvelles


# ---------------------------------------------------------------- programme

def fusion(base: dict, ajout: dict) -> dict:
    resultat = dict(base)
    for cle, valeur in ajout.items():
        if isinstance(valeur, dict) and isinstance(base.get(cle), dict):
            resultat[cle] = fusion(base[cle], valeur)
        elif cle in base:
            resultat[cle] = valeur
        else:
            print(f'Réglage inconnu ignoré : {cle}', file=sys.stderr)
    return resultat


def charger_reglages(chemin: str | None) -> dict:
    reglages = copy.deepcopy(DEFAULTS)
    if chemin and Path(chemin).exists():
        with open(chemin, 'rb') as f:
            reglages = fusion(DEFAULTS, tomllib.load(f))
    elif chemin and chemin != DEFAULT_CONFIG:
        sys.exit(f'Fichier de réglages introuvable : {chemin}')
    return reglages


def notifier(commande: str, a: Anomalie):
    if not commande:
        return
    env = dict(os.environ, ANOMALIE_REGLE=a.regle, ANOMALIE_LIBELLE=LIBELLE[a.regle], ANOMALIE_NOM=a.nom,
               ANOMALIE_GRAVITE=a.gravite, ANOMALIE_DEBUT=datetime.fromtimestamp(a.debut).isoformat(timespec='seconds'),
               ANOMALIE_MESSAGE=a.message)
    try:
        subprocess.run(commande, shell=True, env=env, timeout=60, check=False)
    except (OSError, subprocess.SubprocessError) as error:
        print(f'Notification impossible : {error}', file=sys.stderr)


def analyser(reglages: dict, maintenant: float | None = None, reconstruire=False) -> list[Anomalie]:
    maintenant = maintenant or time.time()
    base = Base(reglages['base'])
    try:
        if reconstruire:
            base.cx.execute('DELETE FROM sources')
        base.ingerer(reglages['journal'])
        base.purger(reglages['conservation_jours'], maintenant)
        if reconstruire:
            premier = base.cx.execute('SELECT MIN(ts) FROM evenements').fetchone()[0] or maintenant
            debut = premier
        else:
            debut = maintenant - reglages['fenetre_heures'] * 3600
        detecteur = Detecteur(base.cx, reglages, maintenant, debut)
        nouvelles = enregistrer(base.cx, detecteur.detecter(), debut, maintenant)
    finally:
        base.close()
    for a in nouvelles:
        print(f'[{a.gravite.upper()}] {heure(a.debut)} {LIBELLE[a.regle]} — {a.message}', flush=True)
        notifier(reglages['commande_notification'], a)
    return nouvelles


def rapport(reglages: dict, jours: float):
    cx = sqlite3.connect(f'file:{reglages["base"]}?mode=ro', uri=True)
    lignes = cx.execute(
        'SELECT debut, fin, gravite, libelle, message FROM anomalies WHERE fin >= ? ORDER BY debut',
        (time.time() - jours * 86400,)).fetchall()
    if not lignes:
        print(f'Aucune anomalie ces {jours:g} derniers jours.')
    for debut, fin, gravite, libelle, message in lignes:
        periode = heure(debut) if fin == debut else f'{heure(debut)} → {heure(fin)}'
        print(f'{periode}  [{gravite}] {libelle}\n    {message}\n')


DEFAULT_CONFIG = '/etc/grovepi-anomalies.toml'


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    p.add_argument('commande', nargs='?', default='analyser',
                   choices=['analyser', 'suivre', 'rapport', 'reconstruire'],
                   help='analyser : une fois ; suivre : en continu ; rapport : afficher les anomalies ; '
                        'reconstruire : relire tout le journal et recalculer toutes les anomalies')
    p.add_argument('-c', '--config', default=DEFAULT_CONFIG, help=f'réglages TOML (défaut {DEFAULT_CONFIG})')
    p.add_argument('--journal', help='journal du plugin (défaut /var/lib/homebridge/grovepi-events.log)')
    p.add_argument('--base', help='base SQLite (défaut /var/lib/grovepi-anomalies/anomalies.db)')
    p.add_argument('--jours', type=float, default=7, help='rapport : nombre de jours (défaut 7)')
    p.add_argument('--version', action='version', version=VERSION)
    args = p.parse_args(argv)
    reglages = charger_reglages(args.config)
    if args.journal:
        reglages['journal'] = args.journal
    if args.base:
        reglages['base'] = args.base
    if args.commande == 'rapport':
        rapport(reglages, args.jours)
    elif args.commande == 'reconstruire':
        analyser(reglages, reconstruire=True)
    elif args.commande == 'analyser':
        analyser(reglages)
    else:
        print(f'Surveillance de {reglages["journal"]} toutes les {reglages["intervalle"]} s.', flush=True)
        while True:
            try:
                analyser(reglages)
            except (sqlite3.Error, OSError) as error:
                print(f'Analyse impossible : {error}', file=sys.stderr, flush=True)
            time.sleep(reglages['intervalle'])


if __name__ == '__main__':
    main()
