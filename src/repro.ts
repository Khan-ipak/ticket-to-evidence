import type { Finding, Lang, TicketFacts } from './types.js';
import { L, sec } from './detectors/util.js';

/**
 * Turns the causal chain into reproduction steps and a capture script.
 * The script records screen + logcat while a human (or an agent driving the
 * device) walks through the steps, so the reproduction itself becomes evidence.
 */
export function buildRepro(ticket: TicketFacts, chain: Finding[], lang: Lang, pkg = 'com.example.app'): { steps: string[]; script: string } {
  const steps: string[] = [];
  const inject: string[] = [];
  const rules = new Set(chain.map((f) => f.rule));
  const f = (rule: string) => chain.find((x) => x.rule === rule);

  const slow = f('slow_dependency');
  const timeout = f('client_timeout_server_success');
  const delayMs = Math.max(Number(timeout?.facts?.clientTimeoutMs ?? 0) + 3_000, Number(slow?.facts?.maxLatencyMs ?? 0), 0);

  steps.push(L(lang, `Install the app version from the ticket${ticket.appVersion ? ` (${ticket.appVersion})` : ''} on a test device/emulator${ticket.device ? ` (customer: ${ticket.device})` : ''}.`, `Установить версию приложения из обращения${ticket.appVersion ? ` (${ticket.appVersion})` : ''} на тестовое устройство/эмулятор${ticket.device ? ` (у клиента: ${ticket.device})` : ''}.`));

  if (rules.has('slow_dependency') || rules.has('client_timeout_server_success')) {
    const target = String(slow?.facts?.source ?? 'upstream');
    steps.push(L(lang, `In the test environment, add ≥ ${sec(delayMs)} s latency to "${target}" (e.g. Toxiproxy / WireMock fixed delay).`, `В тестовом контуре добавить задержку ≥ ${sec(delayMs)} с к «${target}» (например, Toxiproxy / WireMock fixed delay).`));
    inject.push(`# toxiproxy-cli toxic add -t latency -a latency=${Math.round(delayMs)} ${target.replace(/\W+/g, '-')}`);
  }
  if (rules.has('network_loss')) {
    steps.push(L(lang, 'Disable Wi-Fi and mobile data right after tapping "Confirm".', 'Отключить Wi-Fi и мобильные данные сразу после нажатия «Подтвердить».'));
    inject.push('# adb shell svc wifi disable && adb shell svc data disable   # run right after "Confirm"');
  }
  if (rules.has('auth_expired')) {
    steps.push(L(lang, 'Shorten the access-token TTL in the test environment (e.g. 60 s) and wait on the confirm screen until it expires.', 'Сократить TTL access-токена в тестовом контуре (например, до 60 с) и подождать на экране подтверждения, пока он истечёт.'));
  }
  if (rules.has('tls_failure')) {
    steps.push(L(lang, 'Route the device through a proxy presenting a different certificate (mitmproxy) to trigger the pinning check.', 'Пустить трафик устройства через прокси с другим сертификатом (mitmproxy), чтобы сработала проверка пиннинга.'));
  }

  const userSteps = ticket.steps.length
    ? ticket.steps
    : [L(lang, `Repeat the customer’s action${ticket.amounts[0] ? ` (amount ${ticket.amounts[0]}${ticket.currency ? ` ${ticket.currency}` : ''})` : ''}.`, `Повторить действие клиента${ticket.amounts[0] ? ` (сумма ${ticket.amounts[0]}${ticket.currency ? ` ${ticket.currency}` : ''})` : ''}.`)];
  steps.push(...userSteps);

  if (rules.has('duplicate_operation')) {
    steps.push(L(lang, 'When the app shows the error, immediately tap "Retry" / submit the same operation again.', 'Когда приложение покажет ошибку, сразу нажать «Повторить» / отправить ту же операцию ещё раз.'));
  }

  const expected = chain.map((c) => `#   - ${c.title}`).join('\n');
  steps.push(L(lang, 'Expected (bug reproduced): ' + chain.map((c) => c.title).join(' → '), 'Ожидаемо (баг воспроизведён): ' + chain.map((c) => c.title).join(' → ')));

  const script = `#!/usr/bin/env bash
# ticket-to-evidence: reproduction capture for ${ticket.id}
# Records screen + logcat while you (or an agent) perform the steps in repro.md.
# Usage: PKG=${pkg} ./repro.sh
set -euo pipefail
PKG="\${PKG:-${pkg}}"
OUT="repro-\$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT"

command -v adb >/dev/null || { echo "adb not found (install Android platform-tools)"; exit 1; }
adb get-state >/dev/null || { echo "no device/emulator connected"; exit 1; }

# --- 1. Fault injection for this root cause (run in your test environment) ---
${inject.length ? inject.join('\n') : '# (no fault injection needed)'}

# --- 2. Device facts ---
{
  echo "model:   $(adb shell getprop ro.product.model | tr -d '\\r')"
  echo "android: $(adb shell getprop ro.build.version.release | tr -d '\\r')"
  echo "app:     $(adb shell dumpsys package "$PKG" | grep -m1 versionName | tr -d ' \\r')"
  echo "tz:      $(adb shell getprop persist.sys.timezone | tr -d '\\r')"
  echo "time:    $(adb shell date '+%Y-%m-%dT%H:%M:%S%z' | tr -d '\\r')"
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
${expected}
EOF
read -r -p "Press Enter when done… " _

kill "$REC_PID" 2>/dev/null || true
sleep 2
kill "$LOGCAT_PID" 2>/dev/null || true
adb exec-out screencap -p > "$OUT/final-screen.png"
adb pull /sdcard/t2e-repro.mp4 "$OUT/repro.mp4" >/dev/null && adb shell rm /sdcard/t2e-repro.mp4

echo "Saved to $OUT/. Re-run the investigation with the fresh capture:"
echo "  t2e investigate --ticket <ticket.md> --log logcat=$OUT/logcat.txt --log backend=<backend.jsonl>"
`;
  return { steps, script };
}
