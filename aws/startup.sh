#!/bin/bash
# ── Runs on every boot (Spot restart, manual reboot, etc.) ──────────────────
# Registered via: crontab @reboot
# Logs to: /home/ubuntu/startup.log

echo "=== Startup $(date) ==="

# Re-attach Elastic IP (set ALLOCATION_ID in /home/ubuntu/.env.startup)
if [ -f /home/ubuntu/.env.startup ]; then
  source /home/ubuntu/.env.startup
  if [ -n "$ELASTIC_IP_ALLOCATION" ] && [ -n "$AWS_REGION" ]; then
    # Get instance ID from metadata
    INSTANCE_ID=$(curl -s http://169.254.169.254/latest/meta-data/instance-id)
    # Re-associate Elastic IP
    aws ec2 associate-address \
      --instance-id "$INSTANCE_ID" \
      --allocation-id "$ELASTIC_IP_ALLOCATION" \
      --region "$AWS_REGION" 2>/dev/null || echo "EIP re-attach attempted"
    echo "Elastic IP re-association attempted for $INSTANCE_ID"
  fi
fi

# Start virtual display (needed by Puppeteer/Chrome on headless server)
export DISPLAY=:99
Xvfb :99 -screen 0 1280x720x24 &
sleep 2

# Start Whisper API service
source /home/ubuntu/whisper-env/bin/activate
cd /home/ubuntu/money-printer/aws
pm2 resurrect || pm2 start pm2.config.js

echo "=== Startup complete $(date) ==="
