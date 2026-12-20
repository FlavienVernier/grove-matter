#!/bin/sh
# Installation de grovepi-anomalies sur le Raspberry Pi (Raspberry Pi OS).
#
#   sudo ./install.sh                  le détecteur d'anomalies et l'image gnuplot de l'écran
#   sudo ./install.sh --ecran          + l'image en plein écran à l'ouverture de la session graphique (feh)
#   sudo ./install.sh --console        + l'image en plein écran sur la console, sans bureau (fbi)
#   sudo ./install.sh --lnav           + lnav, pour lire le journal en couleurs dans un terminal
#   sudo ./install.sh --grafana        + Grafana, le plugin SQLite et le tableau de bord (lourd)
#   sudo ./install.sh --ecran-grafana  + Grafana en plein écran (Chromium) au lieu de l'image
#
# Rien n'est modifié dans Homebridge ni dans le plugin : le détecteur lit
# seulement /var/lib/homebridge/grovepi-events.log.
set -eu

ICI=$(cd "$(dirname "$0")" && pwd)
PREFIXE=/opt/grovepi-anomalies
UTILISATEUR=grovepi-anomalies
GRAFANA=0 ECRAN=0 CONSOLE=0 LNAV=0 MODE_ECRAN=image

for option in "$@"; do
  case "$option" in
    --ecran) ECRAN=1 ;;
    --console) CONSOLE=1 ;;
    --lnav) LNAV=1 ;;
    --grafana) GRAFANA=1 ;;
    --ecran-grafana) GRAFANA=1 ECRAN=1 MODE_ECRAN=grafana ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "Option inconnue : $option" >&2; exit 2 ;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  echo "À lancer avec sudo : sudo $0 $*" >&2
  exit 1
fi
if ! python3 -c 'import sys; sys.exit(sys.version_info < (3, 11))'; then
  echo "Python 3.11 ou plus récent est nécessaire (Raspberry Pi OS Bookworm ou Trixie)." >&2
  exit 1
fi

echo "== Détecteur d'anomalies et image de l'écran"
command -v gnuplot >/dev/null 2>&1 || apt-get install -y gnuplot-nox
install -d "$PREFIXE"
install -m 0755 "$ICI/grovepi_anomalies.py" "$PREFIXE/"
for dossier in grafana ecran lnav; do
  rm -rf "${PREFIXE:?}/$dossier"
  cp -r "$ICI/$dossier" "$PREFIXE/"
done
chmod 0755 "$PREFIXE/ecran/grovepi-ecran.sh"

if ! id "$UTILISATEUR" >/dev/null 2>&1; then
  useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$UTILISATEUR"
fi
# Pour lire le journal si le dossier de Homebridge n'est pas lisible par tous.
if getent group homebridge >/dev/null; then
  usermod -aG homebridge "$UTILISATEUR"
fi
if [ ! -e /etc/grovepi-anomalies.toml ]; then
  install -m 0644 "$ICI/grovepi-anomalies.toml.example" /etc/grovepi-anomalies.toml
  echo "Réglages : /etc/grovepi-anomalies.toml"
fi
install -m 0644 "$ICI/systemd/grovepi-anomalies.service" "$ICI/systemd/grovepi-image.service" \
  "$ICI/systemd/grovepi-image.timer" /etc/systemd/system/
if [ ! -e /etc/default/grovepi-image ]; then
  printf '%s\n' "# Taille de l'écran en pixels, et durée affichée en heures" "TAILLE=1280x720" "HEURES=24" \
    > /etc/default/grovepi-image
fi
systemctl daemon-reload
systemctl enable grovepi-anomalies.service grovepi-image.timer
systemctl restart grovepi-anomalies.service grovepi-image.timer
if [ ! -e /var/lib/homebridge/grovepi-events.log ]; then
  echo "Attention : /var/lib/homebridge/grovepi-events.log n'existe pas encore. Activer le journal du"
  echo "plugin (section \"journal\"), ou indiquer le bon chemin dans /etc/grovepi-anomalies.toml."
fi

if [ "$GRAFANA" = 1 ]; then
  echo "== Grafana"
  if ! command -v grafana >/dev/null 2>&1 && ! command -v grafana-server >/dev/null 2>&1; then
    apt-get install -y apt-transport-https wget gnupg
    install -d -m 0755 /etc/apt/keyrings
    wget -q -O - https://apt.grafana.com/gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/grafana.gpg
    echo "deb [signed-by=/etc/apt/keyrings/grafana.gpg] https://apt.grafana.com stable main" \
      > /etc/apt/sources.list.d/grafana.list
    apt-get update
    apt-get install -y grafana
  fi
  if command -v grafana >/dev/null 2>&1; then
    grafana cli plugins install frser-sqlite-datasource || grafana cli plugins update frser-sqlite-datasource
  else
    grafana-cli plugins install frser-sqlite-datasource || grafana-cli plugins update frser-sqlite-datasource
  fi
  install -m 0644 "$ICI/grafana/provisioning/datasources/grovepi-anomalies.yaml" /etc/grafana/provisioning/datasources/
  install -m 0644 "$ICI/grafana/provisioning/dashboards/grovepi-anomalies.yaml" /etc/grafana/provisioning/dashboards/
  install -d /etc/systemd/system/grafana-server.service.d
  install -m 0644 "$ICI/grafana/grafana-server.conf" /etc/systemd/system/grafana-server.service.d/grovepi.conf
  systemctl daemon-reload
  systemctl enable grafana-server.service
  systemctl restart grafana-server.service
  echo "Tableau de bord : http://$(hostname).local:3000/d/grovepi-poele (aussi depuis un autre appareil)"
  echo "Compte administrateur Grafana : admin / admin, à changer à la première connexion."
fi

if [ "$ECRAN" = 1 ]; then
  echo "== Écran (session graphique)"
  UTILISATEUR_ECRAN="${SUDO_USER:-}"
  if [ -z "$UTILISATEUR_ECRAN" ] || [ "$UTILISATEUR_ECRAN" = root ]; then
    echo "Lancer avec sudo depuis le compte qui ouvre la session graphique (pas root)." >&2
    exit 1
  fi
  if [ "$MODE_ECRAN" = grafana ]; then
    if ! command -v chromium >/dev/null 2>&1 && ! command -v chromium-browser >/dev/null 2>&1; then
      apt-get install -y chromium
    fi
  else
    command -v feh >/dev/null 2>&1 || apt-get install -y feh
  fi
  MAISON=$(getent passwd "$UTILISATEUR_ECRAN" | cut -d: -f6)
  sudo -u "$UTILISATEUR_ECRAN" mkdir -p "$MAISON/.config/autostart"
  install -m 0644 -o "$UTILISATEUR_ECRAN" "$ICI/ecran/grovepi-ecran.desktop" "$MAISON/.config/autostart/"
  echo "GROVEPI_ECRAN=$MODE_ECRAN" | sudo -u "$UTILISATEUR_ECRAN" tee "$MAISON/.config/grovepi-ecran" >/dev/null
  echo "L'écran du poêle s'ouvrira en plein écran à la prochaine ouverture de session de $UTILISATEUR_ECRAN."
  echo "Pour l'ouvrir tout de suite : $PREFIXE/ecran/grovepi-ecran.sh &   (touche q ou Alt+F4 pour le fermer)"
  echo "Taille de l'image : TAILLE= dans /etc/default/grovepi-image (celle de l'écran, par exemple 1920x1080)."
fi

if [ "$CONSOLE" = 1 ]; then
  echo "== Écran (console, sans bureau)"
  command -v fbi >/dev/null 2>&1 || apt-get install -y fbi
  install -m 0644 "$ICI/systemd/grovepi-ecran-console.service" /etc/systemd/system/
  systemctl daemon-reload
  systemctl enable grovepi-ecran-console.service
  systemctl restart grovepi-ecran-console.service
  echo "L'image du poêle remplace l'invite de connexion de tty1 (Ctrl+Alt+F2 pour une console)."
fi

if [ "$LNAV" = 1 ]; then
  echo "== lnav"
  command -v lnav >/dev/null 2>&1 || apt-get install -y lnav
  if [ -n "${SUDO_USER:-}" ]; then
    sudo -u "$SUDO_USER" lnav -i "$PREFIXE/lnav/grovepi_events.json"
  fi
  lnav -i "$PREFIXE/lnav/grovepi_events.json"
  echo "Lire le journal : lnav /var/lib/homebridge/grovepi-events.log*"
fi

echo
echo "Fait. Anomalies : python3 $PREFIXE/grovepi_anomalies.py rapport"
echo "Image de l'écran : /var/lib/grovepi-anomalies/ecran.png (redessinée chaque minute)"
echo "Suivi du service : journalctl -u grovepi-anomalies -f"
