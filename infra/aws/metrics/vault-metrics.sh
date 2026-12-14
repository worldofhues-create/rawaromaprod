#!/usr/bin/env bash
# G6 unit-health metrics for the vault box, every 5 min via vault-metrics.timer.
# A unit is only reported once it is enabled, so the staged (disabled) units do not alarm before go-live.
set -euo pipefail
# RP-OPS: nothing below names an account, a region or a host. The 2026-12 move to a new account left the
# old account's bucket, host and secret ARN hard-coded here, so every run failed on a service control policy.
# Region: AWS_DEFAULT_REGION / AWS_REGION, else ap-southeast-2.
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-${AWS_REGION:-ap-southeast-2}}"
D=""
for u in vault-api.service nginx.service; do
  systemctl is-enabled --quiet "$u" 2>/dev/null || continue
  v=0; systemctl is-active --quiet "$u" && v=1
  D="$D{\"MetricName\":\"UnitActive\",\"Dimensions\":[{\"Name\":\"Unit\",\"Value\":\"$u\"}],\"Value\":$v,\"Unit\":\"Count\"},"
done
aws cloudwatch put-metric-data --namespace RawAroma/Vault --metric-data "[$D{\"MetricName\":\"MetricsHeartbeat\",\"Value\":1,\"Unit\":\"Count\"}]"
echo ok
