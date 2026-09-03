#!/usr/bin/env bash
set -eu

install -d -m 700 /opt/cloud-mail-alerts
install -m 700 /opt/cloud-mail-bridge/app/ops/mail-health-check.sh /opt/cloud-mail-alerts/mail-health-check.sh
cat > /etc/cron.d/cloud-mail-alerts <<'EOF'
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
*/5 * * * * root /opt/cloud-mail-alerts/mail-health-check.sh >>/var/log/cloud-mail-alerts.log 2>&1
EOF
chmod 644 /etc/cron.d/cloud-mail-alerts
if command -v systemctl >/dev/null 2>&1; then
	systemctl restart cron 2>/dev/null || systemctl restart crond 2>/dev/null || true
fi
