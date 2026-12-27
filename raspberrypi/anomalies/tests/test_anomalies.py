"""Tests du détecteur : python3 -m unittest discover -s tests (depuis raspberrypi/anomalies)."""

import contextlib
import shutil
import io
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

ICI = Path(__file__).resolve().parent
sys.path.insert(0, str(ICI.parent))
sys.path.insert(0, str(ICI))
sys.path.insert(0, str(ICI.parent / 'ecran'))

import grovepi_anomalies as ga  # noqa: E402
import grovepi_image  # noqa: E402
from simulation import scenario  # noqa: E402

# Fin des journaux simulés (07/12 ou 15/12), pour ne pas voir l'écart jusqu'à aujourd'hui.
FIN_7J = ga.horodatage('2026-12-08 00:00:00', '+01:00')
FIN_14J = ga.horodatage('2026-12-15 00:00:00', '+01:00')


class Base(unittest.TestCase):
    def setUp(self):
        self.dossier = tempfile.TemporaryDirectory()
        self.d = Path(self.dossier.name)
        self.journal = self.d / 'grovepi-events.log'
        self.reglages = ga.charger_reglages(None)
        self.reglages['journal'] = str(self.journal)
        self.reglages['base'] = str(self.d / 'anomalies.db')
        self.reglages['conservation_jours'] = 0

    def tearDown(self):
        self.dossier.cleanup()

    def ecrire(self, lignes, chemin=None):
        (chemin or self.journal).write_text('\n'.join(lignes) + '\n', encoding='utf-8')

    def analyser(self, maintenant, reconstruire=True):
        with contextlib.redirect_stdout(io.StringIO()):
            ga.analyser(self.reglages, maintenant=maintenant, reconstruire=reconstruire)
        cx = sqlite3.connect(self.reglages['base'])
        try:
            return cx.execute('SELECT regle, nom, debut, message FROM anomalies ORDER BY debut').fetchall()
        finally:
            cx.close()

    def regles(self, anomalies):
        return sorted({a[0] for a in anomalies})


class Lecture(unittest.TestCase):
    def test_ligne_temp(self):
        ligne = ga.lire_ligne('2026-12-20 08:05:00.500 +01:00 TEMP      Poêle : 18.4 °C, consigne 20 °C ±0.5, '
                              'thermostat marche, chauffe oui (supposé), humidité 45 %.')
        self.assertEqual(ligne.categorie, 'TEMP')
        self.assertEqual(ligne.sujet, 'Poêle')
        self.assertEqual(ligne.ts, ga.horodatage('2026-12-20 07:05:00.500', '+00:00'))
        m = ga.TEMP_RE.match(ligne.message)
        self.assertEqual((m['temp'], m['consigne'], m['chauffe'], m['hum']), ('18.4', '20', 'oui', '45'))

    def test_temperature_inconnue(self):
        m = ga.TEMP_RE.match('température inconnue, consigne 20 °C ±0.5, thermostat arrêt, chauffe non')
        self.assertIsNone(m['temp'])
        self.assertEqual(m['on'], 'arrêt')

    def test_ligne_invalide(self):
        self.assertIsNone(ga.lire_ligne('pas une ligne du journal'))

    def test_changements(self):
        def etat(cat, msg):
            return ga.changement_chauffe(ga.Ligne(0, cat, 'Poêle', msg, ''))
        self.assertEqual(etat('DECISION', 'DÉMARRER le chauffage : 18 °C < 19.5 °C.'), 1)
        self.assertEqual(etat('DECISION', 'ARRÊTER le chauffage : thermostat à l\'arrêt.'), 0)
        self.assertEqual(etat('DEMANDE', 'resynchro (HomeKit) : ..., il est maintenant supposé à l\'arrêt.'), 0)
        self.assertEqual(etat('DEMANDE', 'resynchro (HomeKit) : ..., il est maintenant supposé en marche.'), 1)
        self.assertIsNone(etat('DECISION', 'arrêt voulu (x) mais différé de 12 min : durée minimale.'))


class Ingestion(Base):
    def test_reprise_et_rotation(self):
        lignes = scenario(jours=2, pannes=False)
        moitie = len(lignes) // 2
        # Le plugin a tourné le journal : première moitié dans .1
        self.ecrire(lignes[:moitie], self.d / 'grovepi-events.log.1')
        self.ecrire(lignes[moitie:moitie + 10])
        b = ga.Base(self.reglages['base'])
        self.assertEqual(b.ingerer(self.journal), moitie + 10)
        # De nouvelles lignes, dont une incomplète (en cours d'écriture)
        with open(self.journal, 'a', encoding='utf-8') as f:
            f.write('\n'.join(lignes[moitie + 10:]) + '\n' + lignes[0][:20])
        self.assertEqual(b.ingerer(self.journal), len(lignes) - moitie - 10)
        # Relire ne crée pas de doublon, même si la position est perdue
        b.cx.execute('DELETE FROM sources')
        self.assertEqual(b.ingerer(self.journal), 0)
        n = b.cx.execute('SELECT COUNT(*) FROM mesures').fetchone()[0]
        self.assertEqual(n, 2 * 24 * 12)
        b.close()


class Detection(Base):
    def test_semaines_normales_sans_anomalie(self):
        for dht11 in (False, True):
            with self.subTest(dht11=dht11):
                self.ecrire(scenario(jours=14, pannes=False, pas_capteur=1.0 if dht11 else 0.1))
                Path(self.reglages['base']).unlink(missing_ok=True)
                self.assertEqual(self.analyser(FIN_14J), [])

    def test_pannes(self):
        self.ecrire(scenario(jours=7, pannes=True))
        anomalies = self.analyser(FIN_7J)
        self.assertEqual(self.regles(anomalies), ['erreur', 'hausse_poele_eteint', 'pas_de_hausse_poele_allume',
                                                  'pente_inhabituelle'])
        hausse = next(a for a in anomalies if a[0] == 'hausse_poele_eteint')
        # La panne d'arrêt a lieu le 5/12 (jour 7 - 3)
        self.assertGreater(hausse[2], ga.horodatage('2026-12-05 00:00:00', '+01:00'))
        self.assertLess(hausse[2], ga.horodatage('2026-12-06 00:00:00', '+01:00'))
        self.assertIn('poêle est éteint', hausse[3])

    def test_pannes_dht11(self):
        self.ecrire(scenario(jours=7, pannes=True, pas_capteur=1.0))
        regles = self.regles(self.analyser(FIN_7J))
        self.assertIn('hausse_poele_eteint', regles)
        self.assertIn('pas_de_hausse_poele_allume', regles)

    def test_inertie_apres_arret_ignoree(self):
        # Hausse juste après l'arrêt (le poêle rayonne encore) : pas une anomalie
        self.reglages['hausse_poele_eteint']['delai_apres_arret'] = 60
        lignes = [
            '2026-12-01 08:00:00.000 +01:00 DECISION  Poêle : ARRÊTER le chauffage : 20.6 °C > 20.5 °C.',
        ]
        for k, t in enumerate([20.6, 20.8, 21.0, 21.2, 21.3, 21.3, 21.2, 21.1, 21.0, 20.9, 20.8, 20.7, 20.6, 20.5]):
            lignes.append(f'2026-12-01 08:{k * 5:02d}:00.500 +01:00 TEMP      Poêle : {t} °C, consigne 20 °C ±0.5, '
                          'thermostat marche, chauffe non' if k < 12 else
                          f'2026-12-01 09:{(k - 12) * 5:02d}:00.500 +01:00 TEMP      Poêle : {t} °C, consigne 20 °C '
                          '±0.5, thermostat marche, chauffe non')
        self.ecrire(lignes)
        self.assertEqual(self.analyser(ga.horodatage('2026-12-01 09:10:00', '+01:00')), [])

    def test_hausse_poele_eteint_simple(self):
        lignes = ['2026-12-01 06:00:00.000 +01:00 DECISION  Poêle : ARRÊTER le chauffage : 20.6 °C > 20.5 °C.']
        temps = [19.0] * 24 + [19.0, 19.1, 19.3, 19.5, 19.7, 19.9, 20.0, 20.1]  # 2 h stable puis +1 °C
        for k, t in enumerate(temps):
            minute = 7 * 60 + k * 5
            lignes.append(f'2026-12-01 {minute // 60:02d}:{minute % 60:02d}:00.500 +01:00 TEMP      Poêle : {t} °C, '
                          'consigne 20 °C ±0.5, thermostat marche, chauffe non (supposé)')
        self.ecrire(lignes)
        anomalies = self.analyser(ga.horodatage('2026-12-01 09:40:00', '+01:00'))
        self.assertEqual(self.regles(anomalies), ['hausse_poele_eteint'])

    def soiree_poele_eteint(self, temperature, pas=0.1):
        """Thermostat mis sur Arrêt à 17:44 (appui pour arrêter le poêle), puis une mesure
        toutes les 5 min jusqu'à 23:00 : temperature(minute du jour) -> °C."""
        lignes = [
            '2026-12-25 17:44:00.000 +01:00 DEMANDE   Poêle : thermostat ARRÊT demandé (HomeKit).',
            "2026-12-25 17:44:00.010 +01:00 DECISION  Poêle : ARRÊTER le chauffage : thermostat à l'arrêt.",
            "2026-12-25 17:44:00.011 +01:00 RELAIS    Poêle : appui de 1 s sur le bouton du chauffage pour l'arrêter.",
        ]
        for minute in range(17 * 60 + 45, 23 * 60 + 1, 5):
            t = round(round(temperature(minute) / pas) * pas, 1)
            lignes.append(f'2026-12-25 {minute // 60:02d}:{minute % 60:02d}:00.500 +01:00 TEMP      Poêle : {t} °C, '
                          'consigne 20 °C ±0.5, thermostat arrêt, chauffe non (supposé)')
        self.ecrire(lignes)
        Path(self.reglages['base']).unlink(missing_ok=True)
        return [a for a in self.analyser(ga.horodatage('2026-12-25 23:00:00', '+01:00'))
                if a[0] == 'hausse_poele_eteint']

    def test_cas_du_25_decembre(self):
        # Cas réel : le Pi croit le poêle éteint depuis 17:44 (thermostat sur Arrêt) alors qu'il
        # tourne ; la pièce passe de 18 à 20 °C entre 20:28 et 21:03.
        def temperature(minute):
            debut, fin = 20 * 60 + 28, 21 * 60 + 3
            return 18 + 2 * min(max(minute - debut, 0), fin - debut) / (fin - debut)
        for pas in (0.1, 1.0):
            with self.subTest(capteur=pas):
                anomalies = self.soiree_poele_eteint(temperature, pas)
                self.assertEqual(len(anomalies), 1)
                self.assertLessEqual(anomalies[0][2], ga.horodatage('2026-12-25 20:50:00', '+01:00'))
                self.assertIn('arrêt à', anomalies[0][3])

    def test_rechauffement_lent_poele_eteint(self):
        # +0.3 °C/h seulement (jamais 0.5 °C en 45 min), mais sans arrêt : +1 °C au bout de 3 h 20
        anomalies = self.soiree_poele_eteint(lambda minute: 18 + 0.3 * max(minute - (18 * 60 + 44), 0) / 60)
        self.assertEqual(len(anomalies), 1)
        self.assertGreater(anomalies[0][2], ga.horodatage('2026-12-25 21:50:00', '+01:00'))
        self.assertLess(anomalies[0][2], ga.horodatage('2026-12-25 22:20:00', '+01:00'))
        self.reglages['hausse_poele_eteint']['hausse_totale'] = 0
        self.assertEqual(self.soiree_poele_eteint(lambda minute: 18 + 0.3 * max(minute - (18 * 60 + 44), 0) / 60), [])

    def test_refroidissement_normal(self):
        # Poêle vraiment éteint : la pièce refroidit, avec du bruit de mesure
        import random
        rng = random.Random(3)
        self.assertEqual(self.soiree_poele_eteint(lambda minute: 21 - 0.5 * (minute - 17 * 60) / 60
                                                  + rng.uniform(-0.15, 0.15)), [])

    def test_journal_silencieux(self):
        lignes = []
        for k in range(12):
            lignes.append(f'2026-12-01 08:{k * 5:02d}:00.500 +01:00 TEMP      Poêle : 19 °C, consigne 20 °C ±0.5, '
                          'thermostat marche, chauffe non')
        self.ecrire(lignes)
        self.assertEqual(self.regles(self.analyser(ga.horodatage('2026-12-01 10:00:00', '+01:00'))),
                         ['journal_silencieux'])
        # Un arrêt propre explique le silence
        lignes.append('2026-12-01 09:00:00.000 +01:00 ARRET     Plugin arrêté proprement (arrêt de Homebridge).')
        self.ecrire(lignes)
        Path(self.reglages['base']).unlink()
        self.assertEqual(self.analyser(ga.horodatage('2026-12-01 10:00:00', '+01:00')), [])

    def test_i2c_et_alertes(self):
        lignes = [f'2026-12-01 08:0{k}:00.000 +01:00 I2C       DIGITAL_READ D2 : commande en échec '
                  f'après 12 ms : EIO: i/o error, write' for k in range(6)]
        lignes.append('2026-12-01 08:30:00.000 +01:00 ALERTE    L\'exécution précédente ne s\'est pas arrêtée proprement.')
        self.ecrire(lignes)
        self.assertEqual(self.regles(self.analyser(ga.horodatage('2026-12-01 09:00:00', '+01:00'))),
                         ['alerte_plugin', 'i2c_instable'])

    def test_i2c_rattrape_ignore(self):
        # Journal d'un vrai Pi 3 (firmware 1.2.7) : tout est rattrapé à la 2e tentative.
        lignes = []
        for k in range(22):
            debut = f'2026-12-01 08:{k // 3:02}:{k % 3 * 20:02}'
            port = 'ULTRASONIC_READ D8' if k % 2 else 'DIGITAL_READ D2'
            lignes += [f'{debut}.000 +01:00 I2C       {port} : échec d\'écriture I2C (tentative 1/3) : EIO: i/o error, write',
                       f'{debut}.005 +01:00 I2C       {port} : envoyé à la tentative 2/3.']
        lignes.append('2026-12-01 08:09:00.000 +01:00 I2C       DIGITAL_READ D2 : réponse lente (612 ms).')
        self.ecrire(lignes)
        self.assertEqual(self.analyser(ga.horodatage('2026-12-01 08:15:00', '+01:00')), [])

    def test_fenetre_conserve_les_anciennes(self):
        self.ecrire(scenario(jours=7, pannes=True))
        toutes = self.analyser(FIN_7J)
        # Analyse normale (48 h) : les anomalies plus anciennes restent, sans doublon
        apres = self.analyser(FIN_7J, reconstruire=False)
        self.assertEqual(toutes, apres)

    def test_mesure_aberrante(self):
        lignes = []
        for k, t in enumerate([19.0, 19.1, 25.3, 19.1, 19.2]):
            lignes.append(f'2026-12-01 08:{k * 5:02d}:00.500 +01:00 TEMP      Poêle : {t} °C, consigne 20 °C ±0.5, '
                          'thermostat marche, chauffe oui')
        self.ecrire(lignes)
        self.assertIn('mesure_aberrante', self.regles(self.analyser(ga.horodatage('2026-12-01 08:25:00', '+01:00'))))


@unittest.skipUnless(shutil.which('gnuplot'), 'gnuplot absent')
class Image(Base):
    def test_image(self):
        self.ecrire(scenario(jours=7, pannes=True))
        self.analyser(FIN_7J)
        sortie = self.d / 'ecran.png'
        grovepi_image.dessiner(self.reglages['base'], sortie, maintenant=FIN_7J - 2.5 * 86400)
        self.assertEqual(sortie.read_bytes()[:8], b'\x89PNG\r\n\x1a\n')
        # Base vide : une image quand même (« aucune mesure »)
        vide = self.d / 'vide.db'
        ga.Base(vide).close()
        grovepi_image.dessiner(vide, sortie)
        self.assertGreater(sortie.stat().st_size, 1000)
        self.assertEqual(list(self.d.glob('tmp*.png')), [])


if __name__ == '__main__':
    unittest.main()
