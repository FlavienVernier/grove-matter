# grovepi-anomalies : détection d'anomalies du poêle et écran de suivi

Programme **indépendant du plugin** homebridge-grovepi : il lit seulement le
[journal des événements](../README.md#journal-des-événements) (`grovepi-events.log`)
et ne modifie rien dans Homebridge. On peut l'installer, l'arrêter ou le supprimer
sans toucher au chauffage.

```text
 Homebridge + plugin ──écrit──▶ grovepi-events.log
                                      │ lit (toutes les minutes)
                                      ▼
                             grovepi-anomalies (Python, service systemd)
                                      │ écrit
                                      ▼
                       /var/lib/grovepi-anomalies/anomalies.db (SQLite)
              │ lit                       │ lit (option)             │ lit
              ▼                           ▼                          ▼
   gnuplot ─▶ ecran.png            Grafana ─▶ navigateur     grovepi_anomalies.py rapport
   (chaque minute)                 (téléphone, PC, ou          (texte, en SSH)
              │                     Chromium plein écran)
              ▼
   feh (bureau) ou fbi (console) : plein écran sur l'écran du Raspberry Pi
```

![Écran du poêle](docs/ecran.png)

## Pourquoi ces outils

Aucun outil existant ne sait qu'une hausse de température est anormale *parce que le
poêle est éteint* : il faut connaître l'état du poêle, que seul le journal du plugin
contient. Le détecteur est donc un petit programme dédié, en Python sans aucune
dépendance (Python 3.11+, déjà présent sur Raspberry Pi OS). Pour tout le reste, des
outils existants, choisis légers pour un Raspberry Pi 3 (1 Go) qui fait aussi tourner
Homebridge :

| Outil | Rôle | Mémoire |
|---|---|---|
| [gnuplot](http://www.gnuplot.info/) (paquet `gnuplot-nox`) | Dessine chaque minute l'image de l'écran : température, consigne, poêle allumé, anomalies | quelques Mo, une seconde par minute |
| [feh](https://feh.finalrewind.org/) ou [fbi](https://www.kraxel.org/blog/linux/fbida/) | Affiche l'image en plein écran et la recharge : feh sur le bureau, fbi sur la console sans bureau (Raspberry Pi OS Lite) | ~10 Mo |
| [lnav](https://lnav.org/) | Lire le journal brut en couleurs dans un terminal, filtres et requêtes SQL | à la demande |
| [Grafana](https://grafana.com/) + [plugin SQLite](https://grafana.com/grafana/plugins/frser-sqlite-datasource/) (option) | Tableau de bord interactif (zoom, historique), consultable depuis un téléphone ; alertes Grafana | ~150 Mo, + ~300 Mo pour Chromium en plein écran |

Écartés : **Netdata** (détection automatique par apprentissage, mais elle ne sait pas si
le poêle tourne, et elle est gourmande en mémoire et en écritures sur la carte SD),
**Grafana + Loki** (lit le journal brut, mais ajoute deux services lourds, et les règles
s'écriraient en LogQL).

## Anomalies détectées

| Règle | Gravité | Quand |
|---|---|---|
| `hausse_poele_eteint` | alerte | La pièce se réchauffe alors que le poêle est éteint (pour le Pi), passé `delai_apres_arret` (60 min : un poêle à granulés chauffe encore après l'arrêt). Deux déclencheurs : hausse rapide de `seuil` (0,5 °C) en `fenetre` (45 min), ou hausse lente de `hausse_totale` (1 °C) depuis le point le plus bas de l'arrêt, quelle que soit la durée. Peu importe que le thermostat soit en marche ou sur Arrêt. Poêle resté allumé (appui non pris en compte, contact collé, état supposé faux), ou autre source de chaleur |
| `pas_de_hausse_poele_allume` | alerte | `delai` (45 min) après l'allumage, la température n'a pas monté de `seuil` (0,3 °C) |
| `pente_inhabituelle` | attention | **Analyse statistique** : la vitesse de variation (°C/h, sur 30 min) est très éloignée de l'habitude pour cet état du poêle. L'habitude est apprise sur les 30 derniers jours (médiane et écart absolu médian, insensibles aux valeurs extrêmes). Repère aussi une fenêtre ouverte ou un poêle qui s'éteint en cours de chauffe |
| `mesure_aberrante` | attention | Saut de 3 °C ou plus entre deux mesures proches : capteur défaillant |
| `journal_silencieux` | alerte | Plus de mesure de température depuis 20 min (ou 3 intervalles) sans arrêt du plugin : Homebridge bloqué, Raspberry Pi planté |
| `erreur` | alerte | Lignes `ERREUR` du plugin, par exemple un relais qui ne suit pas la commande |
| `i2c_instable` | attention | 5 commandes I2C perdues ou plus en 10 min. Les échecs rattrapés par une nouvelle tentative (`envoyé à la tentative 2/3`) restent dans le journal mais ne comptent pas |
| `alerte_plugin` | alerte | Lignes `ALERTE` du plugin (contrôle `stoveCheck`, arrêt brutal précédent) |

Le contrôle `stoveCheck` du plugin et ce détecteur se complètent après un arrêt : le plugin
compare une seule fois la température `stoveCheck` minutes (30) après l'arrêt à celle de
l'arrêt, ce qui couvre la première demi-heure, pendant l'inertie que le détecteur ignore. Le
détecteur surveille ensuite toute la période d'arrêt, même des heures plus tard (poêle qui
repart ou n'avait pas pris l'appui).

Les mesures sont lissées (médiane des 3 dernières) pour qu'un capteur qui hésite entre
deux valeurs ne déclenche rien. Avec un **DHT11** (précis au degré), mettre
`seuil = 1.5` et `hausse_totale = 2` dans `[hausse_poele_eteint]`. La règle statistique tient compte du pas du
capteur toute seule.

Le journal doit contenir les températures : laisser `journal.temperatureInterval` du
plugin à 5 min (valeur par défaut), ou moins.

## Installation

Sur le Raspberry Pi, depuis une copie du dépôt :

```sh
cd grove-matter/raspberrypi/anomalies
sudo ./install.sh --ecran --lnav     # avec le bureau graphique
sudo ./install.sh --console --lnav   # Raspberry Pi OS Lite, sans bureau
```

| Option | Ce qui est ajouté |
|---|---|
| *(aucune)* | Le détecteur (`grovepi-anomalies.service`, lecture seule sur `/var/lib/homebridge`) et l'image de l'écran (`grovepi-image.timer`, gnuplot) |
| `--ecran` | L'image en plein écran à chaque ouverture de session (feh, `~/.config/autostart/grovepi-ecran.desktop`). Lancer `sudo` depuis le compte qui ouvre la session, pas depuis root |
| `--console` | L'image en plein écran sur la console tty1, sans bureau (fbi). Remplace l'invite de connexion de tty1 ; Ctrl+Alt+F2 et SSH restent disponibles |
| `--lnav` | lnav et le format du journal |
| `--grafana` | Grafana (dépôt apt officiel), le plugin SQLite, la source de données et le tableau de bord « Poêle : températures et anomalies », sans connexion en lecture seule sur `http://<nom-du-pi>.local:3000/d/grovepi-poele` |
| `--ecran-grafana` | Grafana dans Chromium en plein écran au lieu de l'image (lourd sur un Pi 3) |

Régler la taille de l'image sur celle de l'écran dans `/etc/default/grovepi-image`
(`TAILLE=1920x1080`, `HEURES=24`), puis `sudo systemctl start grovepi-image`.

Pour que l'écran ne se mette pas en veille sur le bureau : `sudo raspi-config` →
*Display Options* → *Screen Blanking* → *No*.

## L'écran

L'image (`/var/lib/grovepi-anomalies/ecran.png`, redessinée chaque minute) montre :

- en haut : température, consigne, poêle allumé ou éteint et depuis quand, âge de la
  dernière mesure (en rouge si plus de 30 min) ;
- la courbe des dernières 24 h, fond orange quand le poêle est allumé, bandes rouges
  (alerte) ou orange (attention) sur les anomalies ;
- en dessous, la liste des anomalies de la période avec leur explication.

Avec Grafana (option), le même contenu en interactif : courbe avec les anomalies en
annotations, frise poêle allumé / éteint, tableau des anomalies, dernières lignes utiles
du journal.

Pour être prévenu ailleurs que sur l'écran : `commande_notification` dans
`/etc/grovepi-anomalies.toml` (exemple avec ntfy.sh dans le fichier).

## Commandes

```sh
python3 /opt/grovepi-anomalies/grovepi_anomalies.py rapport            # anomalies des 7 derniers jours
python3 /opt/grovepi-anomalies/grovepi_anomalies.py rapport --jours 30
sudo -u grovepi-anomalies python3 /opt/grovepi-anomalies/grovepi_anomalies.py reconstruire  # après un changement de réglages
journalctl -u grovepi-anomalies -f                                      # nouvelles anomalies en direct
lnav /var/lib/homebridge/grovepi-events.log*                            # journal brut en couleurs
```

Dans lnav : `:filter-in Poêle`, `:set-min-log-level warning` (seulement alertes et
erreurs), ou des requêtes SQL, par exemple
`;SELECT categorie, count(*) FROM grovepi_events GROUP BY categorie`.

## Réglages

`/etc/grovepi-anomalies.toml`, commenté ; toutes les valeurs par défaut sont dans
[grovepi-anomalies.toml.example](grovepi-anomalies.toml.example). Après un changement :
`sudo systemctl restart grovepi-anomalies`, puis `reconstruire` pour recalculer
l'historique.

## Essayer sans poêle

Un simulateur écrit un journal réaliste (poêle régulé, avec en option un arrêt et un
démarrage que le poêle ne suit pas) :

```sh
python3 tests/simulation.py --jours 14 --pannes > /tmp/grovepi-events.log
python3 grovepi_anomalies.py reconstruire -c '' --journal /tmp/grovepi-events.log --base /tmp/anomalies.db
python3 grovepi_anomalies.py rapport -c '' --base /tmp/anomalies.db --jours 100
```

Tests : `python3 -m unittest discover -s tests`.

Et l'image de l'écran sur ces données :

```sh
python3 ecran/grovepi_image.py --base /tmp/anomalies.db --sortie /tmp/ecran.png
```

## Désinstaller

```sh
sudo systemctl disable --now grovepi-anomalies grovepi-image.timer grovepi-ecran-console
sudo rm -r /opt/grovepi-anomalies /var/lib/grovepi-anomalies /etc/default/grovepi-image \
  /etc/systemd/system/grovepi-anomalies.service /etc/systemd/system/grovepi-image.* \
  /etc/systemd/system/grovepi-ecran-console.service
rm ~/.config/autostart/grovepi-ecran.desktop ~/.config/grovepi-ecran
sudo apt remove gnuplot-nox feh fbi lnav grafana   # ceux qui ne servent plus
```

## Dépannage

- **Écran noir** : `ls -l /var/lib/grovepi-anomalies/ecran.png` (l'image existe-t-elle ?),
  `journalctl -u grovepi-image` (erreur gnuplot ?).
- **Grafana : « file not found » ou « permission denied » sur la base** : voir la
  [FAQ du plugin SQLite](https://github.com/fr-ser/grafana-sqlite-datasource/blob/main/docs/faq.md)
  (`PrivateTmp=false` est déjà réglé par `install.sh`).
- **Aucune mesure** : vérifier que le journal contient des lignes `TEMP`
  (`grep TEMP /var/lib/homebridge/grovepi-events.log | tail`) et le chemin `journal`
  dans `/etc/grovepi-anomalies.toml`.
- **Trop d'alertes `hausse_poele_eteint` en journée** (soleil) : augmenter `seuil` ou
  `fenetre`.
