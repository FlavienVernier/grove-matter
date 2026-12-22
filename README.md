# grove-matter

Piloter des modules **Grove** (relais, LED, boutons, capteurs, écran LCD RGB Backlight...) depuis
l'app **Maison** d'Apple. Le dépôt contient deux versions, au choix selon le matériel :

| Dossier | Version | Matériel | Liaison avec Maison |
|---|---|---|---|
| [`raspberrypi/`](raspberrypi/README.md) | Plugin Homebridge `homebridge-grovepi` | Raspberry Pi 3 ou plus + GrovePi+, GrovePi Zero ou GrovePi | HomeKit via Homebridge (le Pi sert de pont) |
| [`arduino/`](arduino/README.md) | Thermostat Matter | Arduino Nano Matter + Grove Shield for Arduino Nano | Matter sur Thread, sans Raspberry Pi |

## Version Raspberry Pi (`raspberrypi/`)

Plugin Homebridge complet : sorties (interrupteur, prise, lampe, ventilateur, lampe variable),
entrées (boutons, détecteurs, capteurs analogiques, télémètre à ultrasons), capteurs de
température et d'humidité, thermostats de chauffage (dont le mode « bouton poussoir » pour poêle à
granulés) et écran LCD. Il est publié sous le nom npm **`homebridge-grovepi`**.

Installation, configuration et dépannage : [raspberrypi/README.md](raspberrypi/README.md).

À côté, et indépendant du plugin : [`raspberrypi/anomalies/`](raspberrypi/anomalies/README.md) lit
le journal des événements du plugin, détecte les anomalies du chauffage (température qui monte
alors que le poêle est éteint, poêle allumé sans hausse, analyse statistique des variations...) et
les affiche en plein écran sur l'écran du Raspberry Pi (gnuplot ; Grafana en option).

## Version Arduino (`arduino/`)

Le thermostat du plugin (relais, DHT, bouton, LED, écran, réveil par ultrasons), configuré par le
même `config.json` aux ports près, sur une carte
Arduino Nano Matter, qui rejoint directement Maison en Matter sur Thread. Il faut un routeur de
bordure Thread Apple (HomePod mini, HomePod 2ᵉ gén. ou Apple TV 4K avec Thread).

Matériel, branchements et téléversement : [arduino/README.md](arduino/README.md).

## État

Les deux versions sont en cours de développement sur la branche `dev` et n'ont pas encore été
essayées sur du vrai matériel. Les tests du plugin tournent sur une GrovePi simulée
(`cd raspberrypi && npm test`), ceux de la détection d'anomalies sur un poêle simulé
(`cd raspberrypi/anomalies && python3 -m unittest discover -s tests`), ceux du sketch Arduino sur une
carte simulée (`arduino/tests/run.sh`), lancés aussi par GitHub
Actions.

## Licence

MIT, voir [LICENSE](LICENSE).
