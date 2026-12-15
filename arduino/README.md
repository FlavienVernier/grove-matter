# Version Arduino : thermostat Matter sur Thread (sans Raspberry Pi)

Le sketch [`grove_matter_thermostat`](grove_matter_thermostat/) reprend le thermostat du plugin
Homebridge (mode `push` pour poêle à granulés, durées minimales de marche et d'arrêt, bouton, LED,
écran LCD, réveil de l'écran par ultrasons) sur une carte **Arduino Nano Matter**. La carte rejoint
directement l'app Maison en **Matter sur Thread** : plus besoin de Raspberry Pi ni de Homebridge.

> Prototype compilé avec le paquet « Silicon Labs » 5.0.0, pas encore essayé sur le vrai matériel.

## Matériel

| Élément | Référence |
|---|---|
| Carte | Arduino Nano Matter avec headers (ABX00137) |
| Shield | Grove Shield for Arduino Nano v1.2 (Seeed 103100124), **interrupteur sur 3,3 V** |
| Relais | Grove Relay v1.2 (Seeed 103020005), fonctionne en 3,3 V |
| Capteur | Grove DHT11 (bleu) ou DHT22 (blanc) |
| Options | Grove bouton, 2 Grove LED, Grove LCD RGB Backlight (v5 ou plus pour le 3,3 V), Grove Ultrasonic Ranger v2 |
| Réseau | Un routeur de bordure Thread Apple : HomePod mini, HomePod (2ᵉ gén.) ou Apple TV 4K avec Thread |

⚠️ La Nano Matter fonctionne en 3,3 V et ses broches ne supportent pas le 5 V : laisser
l'interrupteur du shield sur **3,3 V**.

## Branchements (par défaut, modifiables dans `config.h`)

| Port Grove du shield | Module |
|---|---|
| D2 | Bouton marche/arrêt |
| D4 | Relais |
| D6 | DHT11 / DHT22 |
| A0 | LED verte (thermostat en marche) |
| A2 | LED rouge (thermostat à l'arrêt) |
| A6 | Télémètre à ultrasons |
| I2C | Écran LCD RGB Backlight |

## Installation

1. Installer l'[IDE Arduino 2](https://www.arduino.cc/en/software).
2. Dans *Préférences → URL de gestionnaire de cartes supplémentaires*, ajouter
   `https://siliconlabs.github.io/arduino/package_arduinosilabs_index.json`.
3. *Gestionnaire de cartes* : installer **Silicon Labs**.
4. *Outils → Carte* : **Arduino Nano Matter**, puis *Outils → Protocol stack* : **Matter**.
5. Ouvrir `grove_matter_thermostat/grove_matter_thermostat.ino`, régler `config.h`, téléverser.

Aucune bibliothèque supplémentaire n'est nécessaire (l'écran et le DHT sont gérés par le sketch).

## Ajout dans l'app Maison

Au premier démarrage, l'écran affiche `Code` suivi du code d'appairage à 11 chiffres (il est aussi
écrit dans le moniteur série à 115200 bauds, avec un lien vers le QR code). Dans Maison :
*Ajouter un accessoire → Plus d'options → Saisir le code*.

Apparaissent alors :

- **Chauffage** : thermostat *Arrêt* / *Chauffage* avec la consigne (10 à 30 °C) et la température ;
- **Chauffage humidite** : l'humidité du DHT ;
- **Ecran** : le rétroéclairage, comme une ampoule couleur ;
- **Chauffage resynchro** (mode `push` seulement) : une prise qui, une fois activée, inverse l'état
  supposé du poêle sans appuyer sur son bouton, puis se remet sur arrêt.

Pour réinitialiser l'appairage, téléverser l'exemple *Matter → matter_decommission*.

## Fonctionnement

Le même que les `thermostats` du plugin (voir le [README du plugin Raspberry Pi](../raspberrypi/README.md#thermostats-thermostats)) :

- chauffe sous consigne − `HYSTERESIS`, s'arrête au‑dessus de consigne + `HYSTERESIS` ;
- `MIN_ON_MINUTES` / `MIN_OFF_MINUTES` : durées minimales de marche et d'arrêt ; mettre le
  thermostat sur *Arrêt* ou perdre la température (3 lectures ratées) arrête tout de suite ;
- `HEATER_PUSH 1` : le relais appuie `PULSE_MS` ms sur le bouton du poêle, une fois par changement ;
- le mode, la consigne et l'état supposé du poêle sont gardés en mémoire flash.

Différences avec la version Raspberry Pi :

- la régulation tourne sur la carte : elle continue sans réseau, le bouton reste actif ;
- après une coupure de courant, la carte ne connaît pas l'heure : les durées minimales repartent de
  zéro (un poêle allumé n'est pas arrêté avant `MIN_ON_MINUTES`, un poêle éteint pas relancé avant
  `MIN_OFF_MINUTES`) ;
- l'écran affiche l'état et la température sur la 1ʳᵉ ligne, et sur la 2ᵉ, toutes les
  `LCD_PAGE_S` secondes : la consigne, l'humidité, puis le temps d'attente restant ou
  « Thread absent » ;
- la configuration se change dans `config.h`, puis on téléverse à nouveau.
