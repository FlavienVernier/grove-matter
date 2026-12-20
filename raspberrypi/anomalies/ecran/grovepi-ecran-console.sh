#!/bin/sh
# Affiche l'image du poêle sur la console tty1 avec fbi, et la recharge chaque minute.
IMAGE="${GROVEPI_IMAGE:-/var/lib/grovepi-anomalies/ecran.png}"
setterm --blank 0 --powerdown 0 --cursor off </dev/tty1 >/dev/tty1 2>/dev/null || true
while true; do
  if [ -s "$IMAGE" ]; then
    # -t 60 -1 : affiche 60 s puis rend la main ; la boucle relit la nouvelle image.
    fbi -T 1 -a --noverbose --nocomments -t 60 -1 --cachemem 0 "$IMAGE" </dev/tty1 >/dev/null 2>&1 || sleep 10
  else
    sleep 10
  fi
done
