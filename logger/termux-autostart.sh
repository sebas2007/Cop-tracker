#!/data/data/com.termux/files/usr/bin/sh
# Makes the logger start by itself whenever the phone boots.
# One-time setup (in Termux):
#   1. Install the "Termux:Boot" app from F-Droid and open it once.
#   2. Run:  sh ~/Cop-tracker/logger/termux-autostart.sh install
#
if [ "$1" = "install" ]; then
  mkdir -p ~/.termux/boot
  cp "$0" ~/.termux/boot/li-heat.sh
  chmod +x ~/.termux/boot/li-heat.sh
  echo "Installed. The logger will start automatically after every reboot."
  exit 0
fi
termux-wake-lock
cd ~/Cop-tracker/logger || exit 1
# restart it if it ever crashes
while true; do
  python run.py
  sleep 30
done
