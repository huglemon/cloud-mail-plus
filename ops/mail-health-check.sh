#!/usr/bin/env bash
set -u

WEBHOOK_FILE=/opt/cloud-mail-bridge/secrets/wecom_webhook
STATE_DIR=/var/lib/cloud-mail-alerts
STATE_FILE="$STATE_DIR/last-alerts"

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"
if [ ! -s "$WEBHOOK_FILE" ]; then
	exit 0
fi

webhook=$(sed -n '1p' "$WEBHOOK_FILE")
send_alert() {
	key=$1
	content=$2
	now=$(date +%s)
	last=$(awk -F '\t' -v k="$key" '$1 == k { print $2; exit }' "$STATE_FILE" 2>/dev/null || true)
	if [ -n "$last" ] && [ $((now - last)) -lt 3600 ]; then
		return 0
	fi
	payload=$(WEBHOOK_CONTENT="$content" python3 - <<'PY'
import json, os
print(json.dumps({"msgtype": "markdown", "markdown": {"content": os.environ["WEBHOOK_CONTENT"]}}))
PY
)
	if curl --fail --silent --show-error --max-time 10 \
		-H 'Content-Type: application/json' --data "$payload" "$webhook" >/dev/null; then
		awk -F '\t' -v k="$key" '$1 != k' "$STATE_FILE" 2>/dev/null > "$STATE_FILE.tmp" || true
		printf '%s\t%s\n' "$key" "$now" >> "$STATE_FILE.tmp"
		mv "$STATE_FILE.tmp" "$STATE_FILE"
		chmod 600 "$STATE_FILE"
	fi
}

issues=()
for container in stalwart cloud-mail-bridge; do
	status=$(docker inspect -f '{{.State.Status}}' "$container" 2>/dev/null || printf 'missing')
	health=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container" 2>/dev/null || printf 'missing')
	if [ "$status" != running ] || { [ "$health" != healthy ] && [ "$health" != none ]; }; then
		issues+=("$container 状态：$status / 健康：$health")
	fi
done

disk=$(df -P /opt/stalwart 2>/dev/null | awk 'NR==2 {gsub(/%/,"",$5); print $5}')
if [ -n "$disk" ] && [ "$disk" -ge 85 ] 2>/dev/null; then
	issues+=("Stalwart 磁盘使用率：${disk}%")
fi

if [ "${#issues[@]}" -gt 0 ]; then
	content="### 邮件服务器健康报警\n> 时间：$(date '+%Y-%m-%d %H:%M:%S %Z')\n$(printf '> %s\\n' "${issues[@]}")> 请立即检查服务器和邮件服务。"
	send_alert "server-health-${issues[*]}" "$content"
fi
