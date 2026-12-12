#!/usr/bin/env bash
set -euo pipefail

# =============================================================================
# External AI Mailbox API — scoped Browser Integrity Check skip
#
# Creates one WAF custom rule:
#   host = mail.inwindoverseas.com
#   path starts with /api/external/ai/ (REST v1 + MCP)
#   action = skip, products = ["bic"]
#
# It does NOT disable BIC globally and does NOT touch the Worker's Bearer
# token, mailbox scope, or permission checks.
#
# Required API token permissions:
#   Zone -> WAF -> Edit
#   Zone -> Zone -> Read
# Zone resources: include inwindoverseas.com
#
# Usage:
#   CLOUDFLARE_API_TOKEN=... bash scripts/cloudflare-ai-waf-skip.sh
#   CF_WAF_TOKEN_FILE=~/.cloudflare-inwind-waf.token bash scripts/cloudflare-ai-waf-skip.sh
#   bash scripts/cloudflare-ai-waf-skip.sh --dry-run
#
# The script never prints the token and is idempotent by rule description.
# =============================================================================

ZONE_ID="${CF_ZONE_ID:-a3ea4284f047d104a6b8370f1f800119}"
API="https://api.cloudflare.com/client/v4"
RULE_DESC="External AI Mailbox API - skip Browser Integrity Check"
EXPRESSION='(http.host eq "mail.inwindoverseas.com" and starts_with(http.request.uri.path, "/api/external/ai/"))'

RULE_JSON="$(jq -n \
  --arg desc "$RULE_DESC" \
  --arg expr "$EXPRESSION" \
  '{
    description: $desc,
    expression: $expr,
    action: "skip",
    action_parameters: { products: ["bic"] },
    logging: { enabled: true },
    enabled: true
  }')"

if [[ "${1:-}" == "--dry-run" ]]; then
  echo "$RULE_JSON"
  exit 0
fi

TOKEN="${CLOUDFLARE_API_TOKEN:-}"
if [[ -z "$TOKEN" && -n "${CF_WAF_TOKEN_FILE:-}" ]]; then
  TOKEN="$(cat "$CF_WAF_TOKEN_FILE")"
fi

if [[ -z "$TOKEN" ]]; then
  echo "Missing Cloudflare API token." >&2
  echo "Set CLOUDFLARE_API_TOKEN or CF_WAF_TOKEN_FILE." >&2
  echo "Required permissions: Zone -> WAF -> Edit, Zone -> Zone -> Read." >&2
  exit 1
fi

api() {
  curl -sS \
    -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" \
    "$@"
}

RULESETS_JSON="$(api "$API/zones/$ZONE_ID/rulesets")"
if [[ "$(jq -r '.success' <<<"$RULESETS_JSON")" != "true" ]]; then
  echo "Failed to list rulesets:" >&2
  jq -r '.errors' <<<"$RULESETS_JSON" >&2
  exit 1
fi

RULESET_ID="$(jq -r '[.result[] | select(.phase == "http_request_firewall_custom") | .id] | first // empty' <<<"$RULESETS_JSON")"

if [[ -n "$RULESET_ID" ]]; then
  RULES_JSON="$(api "$API/zones/$ZONE_ID/rulesets/$RULESET_ID")"
  if [[ "$(jq -r '.success' <<<"$RULES_JSON")" != "true" ]]; then
    echo "Failed to read custom ruleset $RULESET_ID:" >&2
    jq -r '.errors' <<<"$RULES_JSON" >&2
    exit 1
  fi

  EXISTING_ID="$(jq -r --arg desc "$RULE_DESC" --arg expr "$EXPRESSION" \
    '[.result.rules[]? | select(.description == $desc or .expression == $expr) | .id] | first // empty' \
    <<<"$RULES_JSON")"

  if [[ -n "$EXISTING_ID" ]]; then
    EXISTING_EXPR="$(jq -r --arg id "$EXISTING_ID" \
      '.result.rules[]? | select(.id == $id) | .expression' <<<"$RULES_JSON")"
    if [[ "$EXISTING_EXPR" == "$EXPRESSION" ]]; then
      echo "Rule already exists: ruleset=$RULESET_ID rule=$EXISTING_ID"
      exit 0
    fi

    echo "Updating rule $EXISTING_ID to cover REST and MCP..."
    RESP="$(api -X PATCH "$API/zones/$ZONE_ID/rulesets/$RULESET_ID/rules/$EXISTING_ID" --data "$RULE_JSON")"
    if [[ "$(jq -r '.success' <<<"$RESP")" != "true" ]]; then
      echo "Failed to update the rule:" >&2
      jq -r '.errors' <<<"$RESP" >&2
      exit 1
    fi
    echo "Rule updated."
    exit 0
  fi

  echo "Creating rule in custom ruleset $RULESET_ID..."
  RESP="$(api -X POST "$API/zones/$ZONE_ID/rulesets/$RULESET_ID/rules" --data "$RULE_JSON")"
else
  echo "No custom ruleset found; creating one..."
  PAYLOAD="$(jq -n --argjson rule "$RULE_JSON" '{
    name: "External AI machine access",
    kind: "zone",
    phase: "http_request_firewall_custom",
    rules: [$rule]
  }')"
  RESP="$(api -X POST "$API/zones/$ZONE_ID/rulesets" --data "$PAYLOAD")"
fi

if [[ "$(jq -r '.success' <<<"$RESP")" != "true" ]]; then
  echo "Failed to create the rule:" >&2
  jq -r '.errors' <<<"$RESP" >&2
  exit 1
fi

echo "Rule created."
jq -r '.result | "ruleset=\(.ruleset.id // .id // "unknown") rule=\(.rules[0].id // .id // "unknown")"' <<<"$RESP"
