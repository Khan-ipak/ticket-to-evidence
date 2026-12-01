#!/usr/bin/env bash
# ticket-to-evidence: reproduction capture for SUP-48213
# Records screen + logcat while you (or an agent) perform the steps in repro.md.
# Usage: PKG=com.demobank.mobile ./repro.sh
set -euo pipefail
PKG="${PKG:-com.demobank.mobile}"
OUT="repro-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT"

command -v adb >/dev/null || { echo "adb not found (install Android platform-tools)"; exit 1; }
adb get-state >/dev/null || { echo "no device/emulator connected"; exit 1; }

# --- 1. Fault injection for this root cause (run in your test environment) ---
# toxiproxy-cli toxic add -t latency -a latency=33014 processing

# --- 2. Device facts ---
{
  echo "model:   $(adb shell getprop ro.product.model | tr -d '\r')"
  echo "android: $(adb shell getprop ro.build.version.release | tr -d '\r')"
  echo "app:     $(adb shell dumpsys package "$PKG" | grep -m1 versionName | tr -d ' \r')"
  echo "tz:      $(adb shell getprop persist.sys.timezone | tr -d '\r')"
  echo "time:    $(adb shell date '+%Y-%m-%dT%H:%M:%S%z' | tr -d '\r')"
} | tee "$OUT/device.txt"

# --- 3. Record ---
adb logcat -c
adb logcat -v threadtime > "$OUT/logcat.txt" &
LOGCAT_PID=$!
adb shell screenrecord --time-limit 180 /sdcard/t2e-repro.mp4 &
REC_PID=$!

echo
echo "Recording. Perform the steps from repro.md now. Expected:"
cat <<'EOF'
#   - Latency spike in external dependency (processing)
#   - App reported failure, but the server completed the operation
#   - The same money operation was executed twice
EOF
read -r -p "Press Enter when done… " _

kill "$REC_PID" 2>/dev/null || true
sleep 2
kill "$LOGCAT_PID" 2>/dev/null || true
adb exec-out screencap -p > "$OUT/final-screen.png"
adb pull /sdcard/t2e-repro.mp4 "$OUT/repro.mp4" >/dev/null && adb shell rm /sdcard/t2e-repro.mp4

echo "Saved to $OUT/. Re-run the investigation with the fresh capture:"
echo "  t2e investigate --ticket <ticket.md> --log logcat=$OUT/logcat.txt --log backend=<backend.jsonl>"
