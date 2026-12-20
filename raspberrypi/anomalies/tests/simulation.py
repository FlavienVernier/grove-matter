#!/usr/bin/env python3
"""Fabrique un journal grovepi-events.log réaliste : un poêle à granulés régulé
par le thermostat du plugin, avec des pannes ajoutées à la demande.

Sert aux tests, et à essayer le tableau de bord Grafana sans attendre des jours
de vraies mesures :

    python3 tests/simulation.py --jours 7 --pannes > /tmp/grovepi-events.log
    python3 grovepi_anomalies.py reconstruire --journal /tmp/grovepi-events.log --base /tmp/anomalies.db
"""

from __future__ import annotations

import argparse
import random
import sys
from datetime import datetime, timedelta, timezone

ZONE = timezone(timedelta(hours=1))


def horodate(t: datetime) -> str:
    return t.strftime('%Y-%m-%d %H:%M:%S.') + f'{t.microsecond // 1000:03d} +01:00'


class Simulation:
    def __init__(self, debut: datetime, nom='Poêle', consigne=20.0, hysteresis=0.5, graine=1, pas_capteur=0.1):
        self.t = debut
        self.nom = nom
        self.consigne = consigne
        self.hyst = hysteresis
        self.temp = 18.6
        self.chauffe = False        # état supposé par le plugin
        self.poele = False          # état réel du poêle
        self.depuis = debut - timedelta(hours=2)
        self.reel_depuis = self.depuis
        self.lignes: list[str] = []
        self.rng = random.Random(graine)
        self.pas_capteur = pas_capteur  # 0.1 °C (DHT22) ou 1 °C (DHT11)
        self.ne_demarre_pas = False  # panne : le poêle ignore le prochain démarrage
        self.ne_s_arrete_pas = False  # panne : le poêle ignore le prochain arrêt
        self.arret_manuel = None
        self.ecrire('DEMARRAGE', 'Plugin démarré (homebridge-grovepi, GrovePi+, bus I2C 1), pid 812, '
                    'système démarré depuis 2 min.')
        self.ecrire('DEMARRAGE', f'{nom} : état restauré : {self.etat()}, mode bouton poussoir (appui 1 s), x.')

    def ecrire(self, categorie, message, decalage_ms=0):
        t = self.t + timedelta(milliseconds=decalage_ms)
        self.lignes.append(f'{horodate(t)} {categorie.ljust(9)} {message}')

    def etat(self):
        return (f'{round(self.temp, 1)} °C, consigne {self.consigne:g} °C ±{self.hyst:g}, thermostat marche, '
                f'chauffe {"oui" if self.chauffe else "non"} (supposé)')

    def physique(self, dt_h: float):
        reel = (self.t - self.reel_depuis).total_seconds() / 3600
        if self.poele:
            # allumage de 15 min, puis +1.6 °C/h
            vitesse = 1.6 if reel > 0.25 else 0.2
        elif reel < 0.4:
            vitesse = 0.6 * (1 - reel / 0.4)  # inertie après l'arrêt
        else:
            vitesse = -0.08 * (self.temp - 8)  # refroidissement vers 8 °C dehors
        self.temp += vitesse * dt_h

    def commander(self, allumer: bool, raison: str):
        self.ecrire('DECISION', f'{self.nom} : {"DÉMARRER" if allumer else "ARRÊTER"} le chauffage : {raison}.')
        self.ecrire('RELAIS', f'{self.nom} : appui de 1 s sur le bouton du chauffage '
                    f'{"pour le démarrer" if allumer else "pour l arrêter"}.', 1)
        self.ecrire('RELAIS', f'{self.nom} (relais) : D4 <- 1, relu 1 (ok)', 20)
        self.ecrire('RELAIS', f'{self.nom} (relais) : D4 <- 0, relu 0 (ok)', 1040)
        self.chauffe = allumer
        self.depuis = self.t
        if allumer and self.ne_demarre_pas:
            self.ne_demarre_pas = False
        elif not allumer and self.ne_s_arrete_pas:
            self.ne_s_arrete_pas = False
            self.arret_manuel = self.t + timedelta(hours=2)  # éteint à la main 2 h plus tard
        elif self.poele != allumer:
            self.poele = allumer
            self.reel_depuis = self.t

    def pas(self, minutes=5):
        self.t += timedelta(minutes=minutes)
        if self.arret_manuel and self.t >= self.arret_manuel:
            self.poele, self.reel_depuis, self.arret_manuel = False, self.t, None
        self.physique(minutes / 60)
        bruit = self.temp + self.rng.uniform(-0.05, 0.05)
        mesure = round(round(bruit / self.pas_capteur) * self.pas_capteur, 1)
        ecoule = (self.t - self.depuis).total_seconds() / 60
        if not self.chauffe and mesure < self.consigne - self.hyst and ecoule >= 30:
            self.commander(True, f'{mesure} °C < {self.consigne - self.hyst} °C (consigne - hystérésis)')
        elif self.chauffe and mesure > self.consigne + self.hyst and ecoule >= 30:
            self.commander(False, f'{mesure} °C > {self.consigne + self.hyst} °C (consigne + hystérésis)')
        sauve, self.temp = self.temp, mesure
        self.ecrire('TEMP', f'{self.nom} : {self.etat()}, humidité 45 %.', 500)
        self.temp = sauve

    def heures(self, h: float):
        for _ in range(round(h * 12)):
            self.pas()


def scenario(jours=7, pannes=True, pas_capteur=0.1) -> list[str]:
    debut = datetime(2026, 12, 1, 0, 0, tzinfo=ZONE)
    sim = Simulation(debut, pas_capteur=pas_capteur)
    for jour in range(jours):
        if pannes and jour == jours - 3:
            sim.ne_s_arrete_pas = True   # appui d'arrêt non pris en compte
        if pannes and jour == jours - 2:
            sim.ne_demarre_pas = True    # le poêle ne s'allume pas
        sim.heures(24)
    if pannes:
        sim.ecrire('I2C', 'digitalWrite D4 : échec d\'écriture I2C (tentative 1/3) : EREMOTEIO')
        sim.ecrire('ERREUR', 'Poêle (relais) : D4 <- 1, relu 0 (DIFFÉRENT : la carte ne suit pas la commande)', 5)
    return sim.lignes


def main():
    p = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    p.add_argument('--jours', type=int, default=7)
    p.add_argument('--pannes', action='store_true', help='ajouter un arrêt et un démarrage non suivis par le poêle')
    p.add_argument('--dht11', action='store_true', help='capteur au degré près')
    a = p.parse_args()
    sys.stdout.write('\n'.join(scenario(a.jours, a.pannes, 1.0 if a.dht11 else 0.1)) + '\n')


if __name__ == '__main__':
    main()
