#!/bin/sh
# Ecran du poêle en plein écran à l'ouverture de la session graphique, lancé par
# ~/.config/autostart/grovepi-ecran.desktop (installé par install.sh --ecran).
#
# Par défaut : l'image dessinée par gnuplot (grovepi-image.timer), affichée par feh
# et rechargée chaque minute. Très léger.
# Avec GROVEPI_ECRAN=grafana (dans ~/.config/grovepi-ecran) : le tableau de bord
# Grafana dans Chromium en mode kiosque (install.sh --ecran-grafana).

[ -r "$HOME/.config/grovepi-ecran" ] && . "$HOME/.config/grovepi-ecran"
MODE="${GROVEPI_ECRAN:-image}"
IMAGE="${GROVEPI_IMAGE:-/var/lib/grovepi-anomalies/ecran.png}"
URL="${GROVEPI_ECRAN_URL:-http://localhost:3000/d/grovepi-poele?kiosk&refresh=1m&from=now-24h&to=now}"

if [ "$MODE" = image ]; then
  # L'image apparaît une minute après le démarrage du Raspberry Pi.
  i=0
  while [ ! -s "$IMAGE" ] && [ $i -lt 90 ]; do i=$((i + 1)); sleep 2; done
  exec feh --fullscreen --borderless --hide-pointer --auto-zoom --reload 60 \
    --image-bg black --no-menus "$IMAGE"
fi

# Grafana : attendre qu'il réponde (jusqu'à 3 min sur un Pi 3).
i=0
while [ $i -lt 90 ]; do
  if curl -fs -o /dev/null http://localhost:3000/api/health 2>/dev/null; then
    break
  fi
  i=$((i + 1))
  sleep 2
done
for navigateur in chromium chromium-browser; do
  if command -v "$navigateur" >/dev/null 2>&1; then
    # Profil à part : pas de « restaurer les onglets » après une coupure de courant.
    exec "$navigateur" --kiosk --noerrdialogs --disable-infobars --no-first-run \
      --disable-session-crashed-bubble --disable-features=Translate \
      --user-data-dir="$HOME/.cache/grovepi-ecran" --password-store=basic "$URL"
  fi
done
echo "grovepi-ecran : Chromium introuvable (sudo apt install chromium)." >&2
exit 1
