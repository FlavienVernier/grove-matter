#!/usr/bin/env python3
"""Dessine l'image de l'écran du poêle avec gnuplot, à partir de la base de grovepi-anomalies.

Image PNG : température et consigne des dernières heures, périodes où le poêle est
allumé (fond orange), anomalies (bandes rouges) et leur liste en dessous. Elle est
redessinée toutes les minutes par grovepi-image.timer et affichée en plein écran par
un afficheur d'images (fbi sur la console, feh sur le bureau).

Seulement la bibliothèque standard de Python, plus le paquet gnuplot-nox.
"""

from __future__ import annotations

import argparse
import os
import sqlite3
import subprocess
import sys
import tempfile
import textwrap
import time
from datetime import datetime
from pathlib import Path

BASE = '/var/lib/grovepi-anomalies/anomalies.db'
IMAGE = '/var/lib/grovepi-anomalies/ecran.png'


def local(ts: float) -> float:
    """gnuplot affiche les dates en UTC : décaler vers l'heure locale."""
    return ts + datetime.fromtimestamp(ts).astimezone().utcoffset().total_seconds()


def texte(s: str) -> str:
    return '"' + s.replace('\\', '\\\\').replace('"', '\\"') + '"'


def hhmm(ts: float) -> str:
    return datetime.fromtimestamp(ts).strftime('%H:%M')


def depuis(secondes: float) -> str:
    minutes = int(secondes // 60)
    return f'{minutes} min' if minutes < 60 else f'{minutes // 60} h {minutes % 60:02d}'


def donnees(cx, nom, debut, fin):
    mesures = cx.execute('SELECT ts, temperature, consigne FROM mesures WHERE nom = ? AND ts BETWEEN ? AND ? '
                         'ORDER BY ts', (nom, debut, fin)).fetchall()
    etats = cx.execute(
        'SELECT ts, chauffe FROM etats WHERE nom = ? AND ts >= COALESCE((SELECT MAX(ts) FROM etats '
        'WHERE nom = ? AND ts <= ?), 0) AND ts <= ? ORDER BY ts', (nom, nom, debut, fin)).fetchall()
    allume = []
    for k, (ts, chauffe) in enumerate(etats):
        if chauffe:
            a = max(ts, debut)
            b = etats[k + 1][0] if k + 1 < len(etats) else fin
            allume.append((a, min(b, fin)))
    anomalies = cx.execute(
        'SELECT debut, fin, gravite, libelle, message FROM anomalies WHERE fin >= ? AND debut <= ? '
        'ORDER BY debut DESC', (debut, fin)).fetchall()
    return mesures, etats, allume, anomalies


def script(nom, mesures, etats, allume, anomalies, debut, fin, largeur, hauteur, maintenant, sortie):
    police = max(9, round(hauteur / 45))
    lignes = [
        f'set terminal pngcairo size {largeur},{hauteur} background rgb "#111111" font "DejaVu Sans,{police}" noenhanced',
        f'set output {texte(sortie)}',
        'set encoding utf8',
        'set border lc rgb "#888888"',
        'set key at screen 0.06,0.895 left top horizontal textcolor rgb "#dddddd" samplen 2',
        'set xdata time', 'set timefmt "%s"', 'set format x "%H:%M"',
        'set grid lc rgb "#333333"',
        'set tics textcolor rgb "#bbbbbb"',
        'set ylabel "°C" textcolor rgb "#bbbbbb"',
        f'set xrange ["{local(debut):.0f}":"{local(fin):.0f}"]',
    ]
    # En-tête : état actuel
    temp = next((t for _, t, _ in reversed(mesures) if t is not None), None)
    consigne = mesures[-1][2] if mesures else None
    etat = etats[-1] if etats else None
    if etat:
        etat_txt = f'ALLUMÉ depuis {hhmm(etat[0])}' if etat[1] else f'ÉTEINT depuis {hhmm(etat[0])}'
        couleur_etat = '#ff9830' if etat[1] else '#5794f2'
    else:
        etat_txt, couleur_etat = 'état inconnu', '#aaaaaa'
    titre = f'{nom}   {temp:.1f} °C' if temp is not None else f'{nom}   température inconnue'
    if consigne is not None:
        titre += f'   (consigne {consigne:g} °C)'
    age = maintenant - mesures[-1][0] if mesures else None
    age_txt = f'dernière mesure il y a {depuis(age)}' if age is not None else 'aucune mesure'
    couleur_age = '#f2495c' if age is None or age > 1800 else '#aaaaaa'
    lignes += [
        f'set label 1 {texte(titre)} at screen 0.02,0.95 font ",{police * 2}" textcolor rgb "#ffffff"',
        f'set label 2 {texte(etat_txt)} at screen 0.98,0.955 right font ",{round(police * 1.6)}" '
        f'textcolor rgb "{couleur_etat}"',
        f'set label 3 {texte(age_txt + "   " + datetime.fromtimestamp(maintenant).strftime("%d/%m %H:%M"))} '
        f'at screen 0.98,0.905 right textcolor rgb "{couleur_age}"',
    ]
    # Fond orange quand le poêle est allumé, bandes rouges pour les anomalies
    n = 10
    for a, b in allume:
        lignes.append(f'set object {n} rect from "{local(a):.0f}",graph 0 to "{local(b):.0f}",graph 1 '
                      'fc rgb "#ff9830" fs transparent solid 0.18 noborder behind')
        n += 1
    for a, b, gravite, _, _ in anomalies:
        a, b = max(a, debut), min(max(b, a + 600), fin)
        couleur = '#f2495c' if gravite == 'alerte' else '#ffb357'
        lignes.append(f'set object {n} rect from "{local(a):.0f}",graph 0 to "{local(b):.0f}",graph 1 '
                      f'fc rgb "{couleur}" fs transparent solid 0.45 noborder front')
        n += 1
    # Liste des anomalies sous la courbe
    bas = 0.30 if anomalies else 0.06
    if anomalies:
        largeur_texte = max(40, int(largeur / (police * 0.7)))
        y = bas - 0.05
        lignes.append(f'set label 4 {texte(f"Anomalies ({len(anomalies)})")} at screen 0.02,{y:.3f} '
                      'textcolor rgb "#f2495c" font ",{}"'.format(round(police * 1.2)))
        k = 5
        for a, _, gravite, libelle, message in anomalies:
            couleur = '#ff7383' if gravite == 'alerte' else '#ffcb7d'
            morceaux = textwrap.wrap(f'{hhmm(a)}  {libelle} : {message}', largeur_texte,
                                     subsequent_indent='        ', max_lines=2, placeholder=' …')
            for morceau in morceaux:
                y -= 0.042
                if y < 0.01:
                    break
                lignes.append(f'set label {k} {texte(morceau)} at screen 0.02,{y:.3f} textcolor rgb "{couleur}"')
                k += 1
            y -= 0.01
    else:
        lignes.append('set label 4 "Aucune anomalie" at screen 0.98,0.03 right textcolor rgb "#73bf69"')
    lignes += ['set lmargin at screen 0.06', 'set rmargin at screen 0.98',
               f'set bmargin at screen {bas + 0.04:.3f}', 'set tmargin at screen 0.85']
    # Données
    lignes.append('$T << EOD')
    lignes += [f'{local(ts):.0f} {t if t is not None else "NaN"} {c if c is not None else "NaN"}' for ts, t, c in mesures]
    lignes.append('EOD')
    if mesures:
        lignes.append('plot $T using 1:2 with lines lw 3 lc rgb "#ff9830" title "Température", '
                      '$T using 1:3 with steps lw 2 dt 2 lc rgb "#73bf69" title "Consigne"')
    else:
        lignes += ['set yrange [0:1]', 'unset key',
                   'plot NaN notitle']
    return '\n'.join(lignes) + '\n'


def dessiner(base, sortie, heures=24, largeur=1280, hauteur=720, nom=None, maintenant=None):
    maintenant = maintenant or time.time()
    cx = sqlite3.connect(f'file:{base}?mode=ro', uri=True)
    try:
        if nom is None:
            row = cx.execute('SELECT nom FROM mesures ORDER BY ts DESC LIMIT 1').fetchone()
            nom = row[0] if row else 'Poêle'
        debut = maintenant - heures * 3600
        mesures, etats, allume, anomalies = donnees(cx, nom, debut, maintenant)
    finally:
        cx.close()
    dossier = Path(sortie).resolve().parent
    fd, provisoire = tempfile.mkstemp(suffix='.png', dir=dossier)
    os.close(fd)
    try:
        commandes = script(nom, mesures, etats, allume, anomalies, debut, maintenant, largeur, hauteur,
                           maintenant, provisoire)
        subprocess.run(['gnuplot'], input=commandes, text=True, check=True, timeout=60)
        os.chmod(provisoire, 0o644)
        # Remplacement d'un coup : l'afficheur ne lit jamais une image à moitié écrite.
        os.replace(provisoire, sortie)
    finally:
        if os.path.exists(provisoire):
            os.unlink(provisoire)


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    p.add_argument('--base', default=BASE, help=f'base de grovepi-anomalies (défaut {BASE})')
    p.add_argument('--sortie', default=IMAGE, help=f'image PNG (défaut {IMAGE})')
    p.add_argument('--heures', type=float, default=24, help='durée affichée (défaut 24 h)')
    p.add_argument('--taille', default='1280x720', help="taille de l'écran en pixels (défaut 1280x720)")
    p.add_argument('--thermostat', help='nom du thermostat (défaut : le dernier mesuré)')
    a = p.parse_args(argv)
    try:
        largeur, hauteur = (int(x) for x in a.taille.lower().split('x'))
    except ValueError:
        sys.exit(f'Taille invalide : {a.taille} (exemple : 1280x720)')
    dessiner(a.base, a.sortie, a.heures, largeur, hauteur, a.thermostat)


if __name__ == '__main__':
    main()
