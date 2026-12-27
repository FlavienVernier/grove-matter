# homebridge-grovepi

*Version Raspberry Pi du projet [grove-matter](../README.md) : ce dossier `raspberrypi/` contient
le plugin Homebridge (paquet npm `homebridge-grovepi`).*

Plugin [Homebridge](https://homebridge.io) qui expose les modules Grove branchés sur une carte
**GrovePi+**, **GrovePi Zero** ou **GrovePi** (première version) posée sur un Raspberry Pi, pour
les piloter depuis l'app Maison d'Apple. Le Raspberry Pi sert de pont (*bridge*) HomeKit et,
avec Homebridge 2, aussi de pont **Matter** (voir [Matter](#matter)).

> **État :** réécriture complète, testée uniquement avec une carte simulée. Elle n'a pas
> encore été essayée sur du vrai matériel.

> **Sans Raspberry Pi :** une version Arduino du thermostat, en Matter sur Thread pour
> Arduino Nano Matter, est dans [`arduino/`](../arduino/README.md).

## Ce que le plugin sait faire

| Module Grove | Dans l'app Maison | Section |
|---|---|---|
| Relais, LED, buzzer, toute sortie tout-ou-rien | Interrupteur, prise, lampe ou ventilateur, avec *auto-off* (impulsion de portail, gâche, sonnette...) | `outputs` |
| LED sur D3, D5 ou D6 (PWM) | Lampe à intensité variable | `outputs` (`dimmer`) |
| Bouton, capteur tactile, PIR, interrupteur magnétique, inclinaison... | Contact, mouvement, présence, fuite, ou bouton (appui simple, double, long) | `inputs` |
| Capteur analogique (son, lumière, eau, humidité du sol, potentiomètre...) | Pareil, actif au-dessus d'un seuil | `inputs` (`analog`) |
| Télémètre à ultrasons | Présence ou mouvement quand un objet est plus près qu'un seuil | `inputs` (`ultrasonic`) |
| Température et humidité DHT11 (bleu) / DHT22 (blanc, *pro*) | Thermomètre + hygromètre | `sensors` |
| Capteur de température analogique | Thermomètre | `sensors` (`temperature`) |
| Capteur de lumière | Capteur de luminosité (lux approximatifs) | `sensors` (`light`) |
| Capteur de température + relais (+ bouton, + LED) | Thermostat de chauffage | `thermostats` |
| **LCD RGB Backlight** (port I²C) | Lampe de couleur pour le rétroéclairage ; l'écran affiche l'état des autres accessoires | `lcd` |

L'écran LCD n'a pas d'équivalent dans HomeKit. Son rétroéclairage apparaît comme une lampe de
couleur (allumer, éteindre, intensité, couleur), et l'écran affiche à tour de rôle chaque
accessoire : son nom sur la première ligne, son état sur la seconde (« Porte » / « Fermé »,
« Salon » / « 21.5°C 48% »...). Quand un accessoire change, sa page s'affiche aussitôt.

Au redémarrage de Homebridge, les sorties gardent leur état (pas de claquement des relais), sauf
celles qui ont un *auto-off*, qui sont coupées.

## Cartes et ports

Les ports s'écrivent comme sur la carte. Un port `A0`..`A2` peut aussi servir de port numérique.

| Carte (`model`) | Ports numériques | Ports analogiques | PWM (`dimmer`) |
|---|---|---|---|
| GrovePi+ (`grovepi+`, par défaut) | D2 à D8 | A0, A1, A2 | D3, D5, D6 |
| GrovePi Zero (`grovepi0`) | D3 | A0, A1, A2 | D3 |
| GrovePi (`grovepi`) | D2 à D8 | A0, A1, A2 | D3, D5, D6 |

Les ports I²C de la carte sont reliés directement au bus I²C du Raspberry Pi : l'écran LCD y est
piloté sans passer par le microcontrôleur de la GrovePi.

## Matériel et logiciels visés

| | Version |
|---|---|
| Raspberry Pi | 3, 4 ou 5 (Zero 2 W avec la GrovePi Zero) |
| Système | Raspberry Pi OS récent (Trixie, 32 ou 64 bits ; Bookworm fonctionne aussi) |
| Homebridge | 2.x (1.8 et plus accepté, sans Matter) |
| Node.js | 22.12+, 24 ou 26 (installé avec Homebridge) |
| Firmware GrovePi | 1.4 conseillé ; 1.2.x et 1.3 fonctionnent, plus lentement |

## Installation

### 1. Activer l'I²C

```sh
sudo raspi-config nonint do_i2c 0
sudo apt install -y i2c-tools
sudo reboot
```

Après redémarrage, `i2cdetect -y 1` doit afficher `04` (la GrovePi), et `3e` et `62` (ou `30`)
si l'écran LCD est branché.

### 2. Installer Homebridge

Suivre le guide officiel
[Install Homebridge on Raspberry Pi OS](https://github.com/homebridge/homebridge/wiki/Install-Homebridge-on-Raspbian)
(paquet `apt`, qui installe aussi Node.js et l'interface web sur le port 8581).

Le plugin utilise un module natif (`i2c-bus`) compilé à l'installation :

```sh
sudo apt install -y build-essential python3
```

Donner accès à l'I²C à l'utilisateur `homebridge` :

```sh
sudo usermod -aG i2c homebridge
sudo hb-service restart
```

### 3. Installer le plugin

Tant que le plugin n'est pas publié sur npm, l'installer depuis la branche `dev` de GitHub.
Le plugin est dans le sous-dossier `raspberrypi/` du dépôt
[grove-matter](https://github.com/FlavienVernier/grove-matter) : on récupère le dépôt, on en fait
un paquet avec `npm pack`, puis on installe ce paquet.

```sh
sudo apt install -y git
sudo hb-shell
rm -rf /tmp/grove-matter
git clone --depth 1 --branch dev https://github.com/FlavienVernier/grove-matter.git /tmp/grove-matter
npm pack /tmp/grove-matter/raspberrypi --pack-destination /tmp
cd /var/lib/homebridge
npm install /tmp/homebridge-grovepi-1.0.0.tgz
exit
sudo hb-service restart
```

Pour une mise à jour, refaire les mêmes commandes.

## Configuration

Depuis l'interface web : *Plugins* › *GrovePi* › *Paramètres*. Ou directement dans
`config.json`, par exemple avec un relais, un bouton, un capteur DHT et l'écran :

```json
{
  "platforms": [
    {
      "platform": "GrovePi",
      "name": "GrovePi",
      "model": "grovepi+",
      "outputs": [
        { "name": "Portail", "port": "D4", "type": "switch", "autoOff": 0.5 },
        { "name": "Veilleuse", "port": "D5", "type": "dimmer" }
      ],
      "inputs": [
        { "name": "Sonnette", "port": "D2", "type": "button" },
        { "name": "Couloir", "port": "D8", "type": "motion" },
        { "name": "Bruit", "port": "A0", "type": "occupancy", "threshold": 400 }
      ],
      "sensors": [
        { "name": "Salon", "port": "D7", "type": "dht11" }
      ],
      "lcd": { "enabled": true, "name": "Écran", "rotate": 5 }
    }
  ]
}
```

Avec une GrovePi Zero, seuls `D3`, `A0`, `A1` et `A2` existent : par exemple le relais sur `D3`
et un bouton sur `A0` avec `"source": "digital"`.

### Général

| Champ | Défaut | Description |
|---|---|---|
| `model` | `grovepi+` | `grovepi+`, `grovepi0` (GrovePi Zero) ou `grovepi` |
| `pollInterval` | `100` | Lecture des entrées numériques, en ms (20 à 1000) |
| `analogInterval` | `1000` | Lecture des entrées analogiques et ultrasons, en ms |
| `i2cBus` | `1` | Bus I²C (`/dev/i2c-<n>`) |
| `matter` | `true` | Publier aussi les accessoires en Matter quand Matter est activé pour ce bridge (voir [Matter](#matter)). `false` pour ne les publier qu'en HomeKit |

### Sorties (`outputs`)

| Champ | Défaut | Description |
|---|---|---|
| `name` | | Nom dans l'app Maison (obligatoire) |
| `port` | | Port Grove, ex. `D4` (obligatoire) |
| `type` | `switch` | `switch`, `outlet`, `lightbulb`, `fan`, ou `dimmer` (PWM, ports D3, D5, D6) |
| `autoOff` | `0` | Coupe la sortie après ce délai en secondes (décimales acceptées). 0 = reste allumée |

### Entrées (`inputs`)

| Champ | Défaut | Description |
|---|---|---|
| `name` | | Nom dans l'app Maison (obligatoire) |
| `port` | | Port Grove (obligatoire) |
| `type` | `contact` | `contact`, `motion`, `occupancy`, `leak` ou `button` |
| `source` | `digital` sur un port D, `analog` sur un port A | `digital`, `analog` ou `ultrasonic` |
| `threshold` | `512` (analogique), `50` cm (ultrasons) | Seuil d'activation |
| `hysteresis` | `20` (analogique), `5` cm (ultrasons) | Marge avant de redevenir inactif, pour éviter les oscillations |
| `invert` | `false` | Inverse l'état |
| `debounce` | `20` ms (numérique), `0` sinon | Anti-rebond |

Une entrée est **active** quand elle est à l'état haut (bouton appuyé, PIR déclenché...), quand
la valeur analogique dépasse le seuil, ou quand un objet est plus près que le seuil pour les
ultrasons. Pour un capteur de contact, actif = « fermé ». Avec `invert`, c'est l'inverse.

Un bouton (`button`) envoie un appui simple, double (deux appuis en moins de 0,4 s) ou long
(maintenu plus d'1 s), utilisables dans les automatisations.

### Capteurs (`sensors`)

| Champ | Défaut | Description |
|---|---|---|
| `name` | | Nom dans l'app Maison (obligatoire) |
| `port` | | Port Grove (obligatoire). Port A pour `temperature` et `light` |
| `type` | `dht11` | `dht11`, `dht22`, `dht21`, `am2301`, `temperature` ou `light` |
| `interval` | `30` s (DHT), `5` s sinon | Intervalle de lecture. 3 s minimum pour un DHT |
| `maxLux` | `1000` | `light` : le capteur n'est pas étalonné, sa valeur 0–1023 est ramenée à 0–`maxLux` lux |
| `bValue` | `4250` | `temperature` : coefficient B de la thermistance (3975 pour le capteur v1.0) |

### Thermostats (`thermostats`)

Un thermostat regroupe plusieurs modules : un capteur de température, le relais qui commande le
chauffage, et en option un bouton marche/arrêt et deux LED qui montrent s'il est en marche ou
à l'arrêt, et qui clignotent pendant les durées minimales de marche et d'arrêt. Dans l'app Maison, c'est un thermostat avec deux modes, *Arrêt* et *Chauffage*, et une
température de consigne. On peut aussi l'utiliser avec Siri (« règle le chauffage sur 21 degrés »).

Exemple avec une GrovePi+, un DHT11, le relais, un bouton, une LED verte et une LED rouge :

```json
{
  "platform": "GrovePi",
  "name": "GrovePi",
  "model": "grovepi+",
  "thermostats": [
    {
      "name": "Chauffage",
      "sensorType": "dht11",
      "sensorPort": "D7",
      "heaterPort": "D4",
      "buttonPort": "D2",
      "ledOnPort": "D5",
      "ledOffPort": "D6",
      "target": 20
    }
  ],
  "lcd": { "enabled": true, "name": "Écran" }
}
```

| Champ | Défaut | Description |
|---|---|---|
| `name` | | Nom dans l'app Maison (obligatoire) |
| `sensorType` | `dht11` | `dht11`, `dht22`, `dht21`, `am2301` ou `temperature` (analogique, port A) |
| `sensorPort` | | Port du capteur (obligatoire) |
| `heaterPort` | | Port du relais (obligatoire) |
| `heaterMode` | `onoff` | `onoff` : le relais reste fermé tant qu'il faut chauffer. `push` : le relais appuie sur le bouton marche/arrêt du chauffage |
| `pulse` | `1` | Mode `push` : durée de l'appui en secondes (0,1 à 60) |
| `buttonPort` | | Bouton : chaque appui met en marche ou arrête le thermostat |
| `ledOnPort` | | LED allumée quand le thermostat est en marche (verte par exemple). Elle clignote pendant `minOnTime` |
| `ledOffPort` | | LED allumée quand il est à l'arrêt (rouge par exemple). Elle clignote pendant `minOffTime` |
| `target` | `20` | Consigne au premier démarrage, ensuite c'est celle réglée dans Maison qui est gardée |
| `hysteresis` | `0.5` | Chauffe sous consigne − 0,5 °C, s'arrête au-dessus de consigne + 0,5 °C |
| `temperatureOffset` | `0` | Correction du capteur en °C (−10 à 10), ajoutée à chaque mesure : `2` s'il indique 2 °C de moins que la réalité, `-1.5` s'il indique 1,5 °C de trop. Maison, l'écran, le journal et la régulation utilisent la valeur corrigée |
| `minOnTime` | `30` | Durée minimale de marche, en minutes : une fois démarré, le chauffage n'est pas arrêté à cause de la température avant ce délai. 0 = pas de minimum |
| `minOffTime` | `30` | Durée minimale d'arrêt, en minutes : une fois arrêté, le chauffage n'est pas relancé avant ce délai. 0 = pas de minimum |
| `minTemperature` / `maxTemperature` | `10` / `30` | Plage de consigne proposée dans Maison |
| `interval` | `30` s (DHT), `5` s sinon | Intervalle de lecture de la température |
| `stoveCheck` | `30` | Contrôle du chauffage, en minutes : ce délai après un démarrage, la température doit avoir monté de `stoveRise` ; après un arrêt, elle ne doit plus monter. Sinon une alerte est écrite dans le [journal des événements](#journal-des-événements). 0 = pas de contrôle |
| `stoveRise` | `0.3` | Hausse de température (°C) qui prouve que le chauffage a démarré |

Les durées minimales protègent les chauffages à cycles longs, comme un poêle à granulés
(résistance d'allumage, cycle d'extinction) : par exemple, avec une consigne de 20 °C, un delta de
1,5 °C et 30 minutes minimum, le poêle démarre sous 18,5 °C, tourne au moins 30 minutes même si
la pièce dépasse 21,5 °C avant, puis reste arrêté au moins 30 minutes. Mettre le thermostat sur
*Arrêt* ou perdre la mesure de température arrête toujours le chauffage tout de suite. Pour un
radiateur électrique, on peut mettre `0`.

Une LED qui clignote (1 s allumée, 1 s éteinte) indique qu'une durée minimale est en cours :
`ledOnPort` pendant `minOnTime` après un démarrage, `ledOffPort` pendant `minOffTime` après un
arrêt. L'autre LED continue d'indiquer si le thermostat est en marche. Quand la consigne est
atteinte, on voit donc la LED verte fixe (thermostat en marche) et la rouge qui clignote (pas de
redémarrage possible pour l'instant), puis la verte seule. Une durée de 0 = pas de clignotement.

Le relais ne chauffe que si le thermostat est en marche **et** que la température est trop
basse. Si le capteur ne répond plus (3 lectures ratées de suite), le relais est coupé par
sécurité. Le mode et la consigne sont conservés au redémarrage de Homebridge.

#### Chauffage commandé par un bouton poussoir (`"heaterMode": "push"`)

Quand le relais est câblé sur le bouton marche/arrêt du chauffage, chaque changement (démarrer
ou arrêter de chauffer) se fait par un appui de `pulse` secondes : le relais se ferme puis se
rouvre. Le plugin ne peut pas lire l'état du chauffage. Il retient donc l'état qu'il suppose
(allumé ou éteint), y compris après un redémarrage de Homebridge, et n'appuie que quand il faut
le changer.

Si quelqu'un appuie sur le bouton du chauffage à la main, ou si un appui est raté, l'état
supposé ne correspond plus à la réalité. Pour corriger, un interrupteur « *nom* resynchro »
apparaît dans l'app Maison avec le thermostat : l'activer corrige l'état retenu par le
plugin, pas le chauffage :

- thermostat à l'arrêt, chauffage en réalité allumé : le thermostat passe sur *Chauffer*, sans aucun
  appui. Le remettre sur *Arrêt* éteint le chauffage ; changer la consigne le laisse réguler. Sans
  demande dans les 10 minutes, il revient seul sur *Arrêt*, sans appui : une resynchro activée par
  erreur ne peut donc pas faire allumer le chauffage par un arrêt programmé plus tard. Une seconde
  resynchro annule la première. Le plugin ne connaît jamais l'état réel du chauffage : si la
  resynchro est activée par erreur, chauffage éteint, un arrêt demandé pendant ces 10 minutes
  l'allume ;
- thermostat en marche : il continue à réguler à partir de l'état corrigé, et appuie donc si le
  chauffage doit changer.

L'interrupteur se remet tout seul sur arrêt au bout d'une seconde.

Cet interrupteur n'allume pas le chauffage : pour cela, utiliser le thermostat. Activé alors que
l'état supposé est juste, il le fausse. Si l'app Maison ne montre que lui, ouvrir les réglages
de la vignette et afficher les commandes en vignettes séparées.

Exemple : le thermostat croit le chauffage allumé, mais il est éteint. On active « Chauffage
resynchro » : le plugin le considère éteint ; s'il fait trop froid, il appuie une fois et le
chauffage se rallume.

Les ports d'un thermostat lui sont réservés : il ne faut pas les déclarer aussi dans
`outputs`, `inputs` ou `sensors`.

### Écran LCD RGB Backlight (`lcd`)

| Champ | Défaut | Description |
|---|---|---|
| `enabled` | `false` | Mettre à `true` si l'écran est branché sur un port I²C |
| `name` | `Écran` | Nom du rétroéclairage dans l'app Maison |
| `rotate` | `5` | Change de page toutes les N secondes. 0 = affiche seulement le dernier changement |
| `language` | `fr` | Langue des états affichés : `fr` ou `en` |
| `title` | `GrovePi` | Texte affiché quand aucun autre accessoire n'est configuré |
| `wakePort` | | Port d'un télémètre à ultrasons qui allume l'écran quand on approche la main |
| `wakeDistance` | `10` | Distance de déclenchement, en cm |
| `wakeDuration` | `30` | Durée d'allumage, en secondes |

**Allumer l'écran en passant la main.** Avec `wakePort`, un télémètre à ultrasons Grove allume
l'écran (rétroéclairage et texte) pendant `wakeDuration` secondes dès qu'un objet passe à moins
de `wakeDistance` cm ; un nouveau passage relance la durée. On éteint l'écran une fois depuis
l'app Maison : il reste ensuite éteint et ne s'allume qu'au passage de la main. S'il a été
allumé depuis Maison, il reste allumé. Le télémètre est lu 5 fois par seconde.

```json
"lcd": { "enabled": true, "name": "Écran", "wakePort": "D8", "wakeDistance": 10, "wakeDuration": 30 }
```

Les écrans v1 à v4 (rétroéclairage en `0x62`) et v5 (`0x30`) sont reconnus automatiquement.
L'écran ne connaît pas les accents : « Éteint » s'affiche « Eteint ».

Les accessoires sont identifiés par leur port : on peut les renommer dans la configuration sans
perdre leur pièce ni les automatisations dans l'app Maison.

## Matter

Depuis Homebridge 2, un bridge peut publier ses accessoires en **Matter** en plus de HomeKit
(ou à la place). Le plugin s'adapte tout seul : si Matter est activé pour le bridge qui le fait
tourner, chaque accessoire GrovePi est aussi publié en Matter, avec le même comportement
(auto-off, thermostat, écran...). Sinon, rien ne change. L'option `"matter": false` du plugin
permet de ne jamais l'utiliser.

Matter rend le pont utilisable avec d'autres applications que Maison (Google Home, Alexa,
SmartThings, Home Assistant...), et plusieurs à la fois.

### Activer Matter

Dans `config.json`, ajouter un bloc `matter` au bridge :

```json
"bridge": {
  "name": "Homebridge",
  "username": "0E:11:22:33:44:55",
  "port": 51826,
  "pin": "031-45-154",
  "matter": { "port": 5540 }
}
```

Le plus simple est de faire tourner GrovePi dans un **bridge enfant** (*child bridge*) réservé
à Matter, avec HomeKit coupé pour ce bridge : dans le bloc de la plateforme,

```json
"_bridge": {
  "username": "0E:AA:BB:CC:DD:01",
  "port": 51900,
  "hap": { "enabled": false },
  "matter": { "port": 5541 }
}
```

Au démarrage, le journal de Homebridge affiche le **code d'appairage Matter** (« Manual Pairing
Code ») et un QR code. Dans Maison : *Ajouter un accessoire › Plus d'options*, puis saisir le
code. Apple demande un concentrateur domestique (HomePod ou Apple TV) pour les accessoires Matter.

⚠️ Si le même bridge est publié en HomeKit **et** en Matter, n'ajouter que l'un des deux dans
Maison, sinon chaque accessoire apparaît en double.

### Correspondance

| GrovePi | Appareil Matter |
|---|---|
| Sortie `switch`, `outlet` | Prise (On/Off Plug-in Unit) |
| Sortie `lightbulb` | Lampe (On/Off Light) |
| Sortie `dimmer` | Lampe à variateur (Dimmable Light) |
| Sortie `fan` | Ventilateur (marche/arrêt) |
| Entrée `contact` | Capteur de contact |
| Entrée `leak` | Détecteur de fuite d'eau |
| Entrée `motion`, `occupancy` | Capteur de présence (Occupancy Sensor) |
| Entrée `button` | Bouton (Generic Switch) : appuis simple, double et long reconnus par le contrôleur Matter |
| Capteur DHT | Capteur de température, avec l'humidité en sous-appareil |
| Capteur `temperature`, `light` | Capteur de température, capteur de luminosité |
| Thermostat | Thermostat en chauffage seul (arrêt / chauffage, consigne), humidité en sous-appareil, et en mode `push` un interrupteur « resynchro » |
| Écran LCD | Lampe couleur (Extended Color Light) ; une température de blanc est convertie en couleur approchée |

Une commande venue de Matter s'affiche aussi dans HomeKit, et inversement. Un accessoire retiré
de la configuration est aussi retiré de Matter.

## Journal des événements

Le plugin écrit tout ce qui se passe dans un fichier texte, une ligne par événement, pour
pouvoir comprendre après coup pourquoi le chauffage ne s'est pas allumé (ou pas arrêté) :
relais qui colle, bug du programme, ou poêle qui n'a pas réagi.

Par défaut le fichier est `grovepi-events.log` dans le dossier de Homebridge
(`/var/lib/homebridge/grovepi-events.log` avec l'image Homebridge). Pour le suivre en direct :

```sh
tail -f /var/lib/homebridge/grovepi-events.log
# ou seulement les alertes et les erreurs :
grep -E "ALERTE|ERREUR" /var/lib/homebridge/grovepi-events.log*
```

Exemple (poêle en mode `push`) :

```text
2026-12-20 08:00:00.000 +01:00 DEMANDE   Poêle : thermostat MARCHE demandé (HomeKit).
2026-12-20 08:00:00.010 +01:00 DECISION  Poêle : DÉMARRER le chauffage : 18 °C < 19.5 °C (consigne - hystérésis).
2026-12-20 08:00:00.011 +01:00 RELAIS    Poêle : appui de 1 s sur le bouton du chauffage pour le démarrer.
2026-12-20 08:00:00.030 +01:00 RELAIS    Poêle (relais) : D4 <- 1, relu 1 (ok)
2026-12-20 08:00:01.050 +01:00 RELAIS    Poêle (relais) : D4 <- 0, relu 0 (ok)
2026-12-20 08:30:00.000 +01:00 ALERTE    Poêle : seulement +0 °C en 30 min depuis le démarrage (18 -> 18 °C) : le chauffage ne semble pas avoir démarré. [...]
```

| Catégorie | Ce qui est noté |
|---|---|
| `DEMARRAGE` / `ARRET` | Démarrage et arrêt propre du plugin, état restauré, durée depuis le démarrage du Raspberry Pi. Une `ALERTE` signale un arrêt brutal précédent (plantage, coupure de courant) |
| `CONFIG` | Réglages de chaque thermostat, erreurs de configuration |
| `CARTE` | GrovePi trouvée (firmware) ou absente |
| `DEMANDE` | Chaque demande et sa source : `HomeKit`, `Matter`, `bouton`, auto-off, resynchro |
| `DECISION` | Chaque décision du thermostat avec sa raison (température, consigne, hystérésis), y compris les démarrages ou arrêts différés par `minOnTime` / `minOffTime` |
| `RELAIS` | Chaque écriture sur un relais, **relue sur la carte** juste après (`relu 1 (ok)`) |
| `TEMP` | Température, consigne et état, toutes les `temperatureInterval` minutes |
| `CAPTEUR` / `ENTREE` | Capteur qui ne répond plus ou qui revient, appuis sur le bouton, entrées |
| `I2C` | Erreurs I²C, nouvelles tentatives, commandes lentes ou en échec |
| `CONTROLE` / `ALERTE` | Contrôle du chauffage (`stoveCheck`) : la température a-t-elle monté après un démarrage, ou cessé de monter après un arrêt ? |
| `ERREUR` | Toute commande qui a échoué |

Comment lire le journal quand le chauffage ne s'est pas allumé :

- **Pas de ligne `DECISION ... DÉMARRER`** au moment voulu : c'est le programme (ou ses réglages :
  consigne, hystérésis, durée minimale de repos, thermostat à l'arrêt, température inconnue).
  La raison de chaque décision est écrite sur la ligne.
- **`DECISION` présente mais `ERREUR` ou `I2C` à la place des lignes `RELAIS ... (ok)`** : la commande
  n'est pas arrivée à la carte (I²C, carte GrovePi).
- **`RELAIS ... relu 1 (ok)` puis `ALERTE ... ne semble pas avoir démarré`** : la GrovePi a bien
  alimenté le relais ; c'est le contact du relais ou le poêle (allumage, granulés, erreur affichée sur
  le poêle). La relecture voit la sortie de la GrovePi, pas le contact du relais : pour distinguer un
  contact qui colle d'un poêle en défaut, regarder si le relais « claque » et si son voyant s'allume,
  ou ajouter un retour (voir plus bas).
- **`ALERTE ... la température monte encore` après un arrêt** : le poêle tourne peut-être toujours
  (appui non pris en compte, contact collé). En mode `push`, utiliser ensuite la resynchro.

Pour une détection automatique des anomalies (température qui monte alors que le poêle est
éteint, par exemple) et un affichage en plein écran sur l'écran du Raspberry Pi, voir
[anomalies/](anomalies/README.md) : un programme à part, qui ne fait que lire ce journal.

Réglages (section `journal`, tous facultatifs) :

| Champ | Défaut | Description |
|---|---|---|
| `enabled` | `true` | `false` pour ne pas écrire de journal |
| `path` | `<dossier Homebridge>/grovepi-events.log` | Chemin du fichier |
| `maxSize` | `5` | Taille maximale en Mo ; le fichier est alors renommé en `.1` (l'ancien `.1` en `.2`, etc.) |
| `files` | `5` | Nombre d'anciens fichiers gardés |
| `temperatureInterval` | `5` | Une ligne `TEMP` toutes les N minutes ; 0 = seulement avec les décisions |

Les lignes sont écrites tout de suite sur la carte SD, pour rester lisibles après une coupure
de courant. Avec les réglages par défaut le journal occupe au plus 30 Mo.

## Dépannage

- **`Unable to open /dev/i2c-1`** : l'I²C n'est pas activé, ou l'utilisateur `homebridge` n'est
  pas dans le groupe `i2c` (voir les étapes 1 et 2, puis redémarrer Homebridge).
- **`No GrovePi answering at I2C address 0x04`** : la carte est mal enfoncée, ou n'est pas
  alimentée. `i2cdetect -y 1` doit afficher `04`.
- **`GrovePi firmware 1.2.x is old`** : tout fonctionne, mais chaque lecture attend 100 ms.
  Mettre à jour le firmware en 1.4 avec le script `Firmware/firmware_update.sh` du dépôt
  [DexterInd/GrovePi](https://github.com/DexterInd/GrovePi/tree/master/Firmware).
- **Erreurs I²C fréquentes (`Remote I/O error`)** : le microcontrôleur de la GrovePi étire
  l'horloge I²C, ce que le contrôleur I²C du Raspberry Pi 3 gère mal. La bibliothèque officielle
  contourne le problème avec un bus I²C logiciel. On peut faire pareil : dans
  `/boot/firmware/config.txt`, remplacer `dtparam=i2c_arm=on` par
  `dtoverlay=i2c-gpio,bus=3,i2c_gpio_sda=2,i2c_gpio_scl=3`, redémarrer, puis mettre
  `"i2cBus": 3` dans la configuration (et `i2cdetect -y 3` pour vérifier).
- **Un capteur DHT affiche « Ne répond pas »** : vérifier le type (`dht11` pour le bleu, `dht22`
  pour le blanc) et le port. Une lecture ratée de temps en temps est normale avec ces capteurs.
- **`Matter: unable to publish the accessories`** : le serveur Matter du bridge n'a pas démarré ;
  l'erreur exacte est plus haut dans le journal (port déjà utilisé, IPv6 désactivé...). Les
  accessoires HomeKit ne sont pas touchés.
- **`Unable to load the "i2c-bus" module`** : le module natif n'a pas été compilé ; installer
  `build-essential` puis réinstaller le plugin.

## Développement

Depuis la racine du dépôt :

```sh
cd raspberrypi
npm install
npm test
```

Les tests tournent sans Raspberry Pi : ils simulent le bus I²C, le firmware de la GrovePi
(1.4 et 1.2) et l'écran LCD.

Le code est organisé ainsi :

- `src/i2c.js` : accès à `/dev/i2c-*`
- `src/grovepi.js` : protocole du firmware GrovePi (commandes de 4 octets à l'adresse 0x04)
- `src/lcd.js` : écran LCD RGB Backlight (texte en 0x3E, rétroéclairage en 0x62 ou 0x30)
- `src/grovepi-controller.js` : lecture périodique des entrées et capteurs, seuils, anti-rebond
- `src/outputs.js` : sorties numériques et PWM
- `src/accessories/thermostat-accessory.js` : régulation du thermostat
- `src/platform.js` et `src/accessories/` : intégration Homebridge / HomeKit
- `src/matter.js` : publication des mêmes accessoires en Matter (Homebridge 2)

## Licence

MIT
