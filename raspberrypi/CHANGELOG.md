# Changelog

## 1.0.0 — homebridge-grovepi (en cours, branche `dev`)

Le dépôt s'appelle désormais `grove-matter` ; le plugin vit dans le dossier `raspberrypi/`,
à côté de la version Arduino (`arduino/`). Le paquet npm garde le nom `homebridge-grovepi`.

Le plugin passe de la PiFace Digital à la GrovePi. Le dépôt et le paquet s'appellent
désormais `homebridge-grovepi` ; la plateforme s'appelle `GrovePi`.

- Matter (Homebridge 2) : quand Matter est activé pour le bridge, chaque accessoire est aussi
  publié en Matter (prises, lampes, variateur, ventilateur, capteurs, bouton, thermostat avec
  resynchro, écran LCD en lampe couleur). Option `matter: false` pour ne garder que HomeKit.
- Cartes GrovePi+, GrovePi Zero et GrovePi (même firmware), sur l'I²C du Raspberry Pi
  (module natif `i2c-bus`). Firmware 1.4 conseillé, 1.2.x et 1.3 acceptés.
- Ports désignés comme sur la carte (`D4`, `A0`...) et vérifiés selon la carte.
- Sorties : interrupteur, prise, lampe, ventilateur, lampe variable (PWM) ; auto-off.
- Entrées numériques, analogiques avec seuil et hystérésis, télémètre à ultrasons.
- Capteurs : DHT11/DHT22 (température et humidité), température analogique, lumière.
- Thermostat de chauffage : capteur de température + relais, bouton marche/arrêt et LED
  d'état en option, coupure de sécurité si le capteur ne répond plus. Mode `push` pour un
  chauffage à bouton poussoir : impulsion réglable, état supposé mémorisé, interrupteur de
  resynchronisation. Durées minimales de marche et d'arrêt (30 min par défaut) pour les
  poêles à granulés.
- Correction du capteur du thermostat (`temperatureOffset`, 0 par défaut), ajoutée à chaque mesure.
- LED du thermostat : clignotement (1 s / 1 s) pendant les durées minimales de marche et d'arrêt
  (`minOnTime` et `minOffTime`). Une LED en panne ne bloque plus le relais.
- Thermostat en mode `push` : déclaré service principal, pour que l'app Maison montre le thermostat
  et non l'interrupteur « resynchro » ; cet interrupteur porte désormais son propre nom.
- Resynchro : ne corrige que l'état supposé. Thermostat à l'arrêt et chauffage en réalité allumé, elle
  passe le thermostat sur *Chauffer* sans appui ; le remettre sur *Arrêt* éteint le chauffage. Sans
  demande dans les 10 minutes, retour à *Arrêt* sans appui (même comportement sur Arduino).
- Journal des événements (`grovepi-events.log`) : demandes et leur source, décisions du
  thermostat avec leur raison, chaque écriture de relais relue sur la carte (et réécrite si la
  carte ne suit pas), erreurs et nouvelles tentatives I²C, températures, démarrages et arrêts
  (arrêt brutal détecté). Contrôle du chauffage (`stoveCheck`) : alerte si la température ne
  monte pas après un démarrage ou monte encore après un arrêt.
- Écran LCD RGB Backlight (v1 à v5) : rétroéclairage piloté comme une lampe de couleur,
  affichage de l'état des accessoires, allumage temporaire par télémètre à ultrasons.
- Repris de la version PiFace : plateforme Homebridge 2, interface de configuration,
  bouton simple/double/long, accessoires conservés quand le matériel ne répond pas, tests.

Historique de l'ancien plugin `homebridge-pifacedigital` :

## 2.0.0 (en cours, branche `dev`)

Réécriture complète.

- Plugin de type *platform* (un seul bloc de configuration pour toutes les entrées/sorties),
  compatible Homebridge 2.x et 1.8+, Node.js 22+.
- Interface de configuration dans Homebridge UI (`config.schema.json`).
- Pilote SPI du MCP23S17 en JavaScript (`spi-device`) : le script Python
  `PifaceDigital.py`, `pifacedigitalio` et le service systemd ne sont plus nécessaires.
- Sorties : interrupteur, prise, lampe, ventilateur ; auto-off en secondes.
- Entrées : contact, mouvement, présence, fuite, bouton (simple, double, long) ; inversion et anti-rebond.
- Plusieurs cartes (adresses 0 à 3).
- Les erreurs SPI ne font plus planter Homebridge.
- Corrige la logique on/off inversée et les autres bugs de la version 1.

## 1.0.0 (2017)

Version d'origine : plugin *accessory* qui appelle un script Python.
