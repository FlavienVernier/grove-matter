# Version Arduino : thermostat Matter sur Thread (sans Raspberry Pi)

Le sketch [`grove_matter_thermostat`](grove_matter_thermostat/) reprend le thermostat du plugin
Homebridge (mode `push` pour poêle à granulés, durées minimales de marche et d'arrêt, bouton, LED,
écran LCD, réveil de l'écran par ultrasons) sur une carte **Arduino Nano Matter**. La carte rejoint
directement l'app Maison en **Matter sur Thread** : plus besoin de Raspberry Pi ni de Homebridge.

**La configuration est le `config.json` du Raspberry Pi**, avec les mêmes champs, les mêmes valeurs par
défaut et les mêmes limites : seuls les ports changent.

> Prototype pas encore essayé sur le vrai matériel. La lecture du `config.json` est testée sur PC
> (carte simulée), mais cette version n'a pas encore été recompilée pour la carte ; la précédente
> l'avait été avec le paquet « Silicon Labs » 5.0.0.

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

## Branchements (ceux du `config_json.h` fourni)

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
5. Ouvrir `grove_matter_thermostat/grove_matter_thermostat.ino`, coller la configuration dans `config_json.h`
   (voir ci-dessous), téléverser.

Aucune bibliothèque supplémentaire n'est nécessaire (l'écran et le DHT sont gérés par le
sketch, [ArduinoJson](https://arduinojson.org) 7.4.2, licence MIT, est fourni avec).

## Reprendre le config.json du Raspberry Pi

1. Dans Homebridge, copier le `config.json` (onglet *Configuration*), en entier ou seulement le bloc
   `"platform": "GrovePi"`. Le bloc seul suffit, et évite de recopier le code PIN du bridge.
2. Dans l'IDE Arduino, onglet `config_json.h`, le coller entre les deux lignes `//====`.
3. Changer les ports. Le shield n'a que **D2, D4, D6, A0, A2 et A6**. Par exemple :

   | Champ | GrovePi+ | Shield Nano |
   |---|---|---|
   | `buttonPort` | D2 | D2 |
   | `heaterPort` | D4 | D4 |
   | `sensorPort` | D7 | **D6** |
   | `ledOnPort` | D5 | **A0** |
   | `ledOffPort` | D6 | **A2** |
   | `wakePort` | D8 | **A6** |

4. Téléverser.

Si un port n'existe pas sur le shield, ou si le JSON est incorrect, la carte ne commande rien :
l'écran devient rouge et affiche le champ en cause (`sensorPort D7`), et le moniteur série donne
l'explication complète. Une valeur hors limites est remplacée par sa valeur par défaut, comme sur le
Pi, et signalée dans le moniteur série.

Champs repris, décrits dans le [README du plugin](../raspberrypi/README.md#thermostats-thermostats) :

- `thermostats` : tous, dont `temperatureOffset`, `stoveCheck`, `stoveRise`, et le clignotement des
  LED pendant `minOnTime` / `minOffTime` ;
- `lcd` : tous sauf `title` ;
- `journal` : `enabled` et `temperatureInterval`. Les messages vont dans le moniteur série.

Sans effet ici : `model`, `i2cBus`, `pollInterval`, `analogInterval`, `matter`, et `path`, `maxSize`,
`files` du journal (la carte n'a pas de fichiers). `outputs`, `inputs`, `sensors` et un second
thermostat sont ignorés, avec un message : la carte ne gère qu'un thermostat.

## Ajout dans l'app Maison

Au premier démarrage, l'écran affiche `Code` suivi du code d'appairage à 11 chiffres (il est aussi
écrit dans le moniteur série à 115200 bauds, avec un lien vers le QR code). Dans Maison :
*Ajouter un accessoire → Plus d'options → Saisir le code*.

Apparaissent alors :

- **Chauffage** (le `name` du thermostat) : thermostat *Arrêt* / *Chauffage* avec la consigne (`minTemperature` à `maxTemperature`) et la température ;
- **Chauffage humidité** : l'humidité du DHT ;
- **Écran** : le rétroéclairage, comme une ampoule couleur ;
- **Chauffage resynchro** (mode `push` seulement) : une prise qui, une fois activée, inverse l'état
  supposé du poêle, puis se remet sur arrêt. Si le thermostat était
  sur *Arrêt* et que le poêle est désormais supposé allumé, le thermostat passe sur *Chauffage*, sans
  appui : le remettre sur *Arrêt* dans les 10 minutes éteint le poêle. Sinon il revient seul sur
  *Arrêt*, sans appui.

Pour réinitialiser l'appairage, téléverser l'exemple *Matter → matter_decommission*.

## Fonctionnement

Le même que les `thermostats` du plugin (voir le [README du plugin Raspberry Pi](../raspberrypi/README.md#thermostats-thermostats)) :

- chauffe sous consigne − `hysteresis`, s'arrête au‑dessus de consigne + `hysteresis` ;
- `minOnTime` / `minOffTime` : durées minimales de marche et d'arrêt, pendant lesquelles la LED verte
  ou rouge clignote ; mettre le thermostat sur *Arrêt* ou perdre la température (3 lectures ratées)
  arrête tout de suite ;
- `"heaterMode": "push"` : le relais appuie `pulse` secondes sur le bouton du poêle, une fois par
  changement ;
- le mode, la consigne et l'état supposé du poêle sont gardés en mémoire flash.

Différences avec la version Raspberry Pi :

- la régulation tourne sur la carte : elle continue sans réseau, le bouton reste actif ;
- après une coupure de courant, la carte ne connaît pas l'heure : une durée minimale en cours repart de
  zéro (sur le Pi, elle continue) ;
- pas de fichier journal, donc pas de détection d'anomalies (`raspberrypi/anomalies/`) : l'alerte de
  `stoveCheck` n'apparaît que dans le moniteur série ;
- l'écran affiche l'état et la température sur la 1ʳᵉ ligne, et sur la 2ᵉ, toutes les
  `rotate` secondes : la consigne, l'humidité, puis le temps d'attente restant ou
  « Thread absent » ;
- la configuration se change dans `config_json.h`, puis on téléverse à nouveau.

## Tests

`arduino/tests/run.sh` (g++ et Node 22 ou plus) fait tourner le sketch sur une carte simulée, et vérifie
que les mêmes `config.json` sont lus de la même façon par le plugin et par le sketch. Un champ ajouté
au thermostat ou à l'écran du plugin et oublié ici fait échouer le test.
