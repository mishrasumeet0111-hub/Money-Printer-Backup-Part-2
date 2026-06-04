#!/bin/bash
# ── Money Printer AWS Server Setup ──────────────────────────────────────────
# Run ONCE on a fresh g4dn.xlarge Ubuntu 22.04 instance.
# Usage: chmod +x setup.sh && sudo ./setup.sh
# Takes ~20 minutes (mostly model download).

set -e
REPO="https://github.com/poweredbypipsllc-oss/summit-claims-advisors.git"
APP_DIR="/home/ubuntu/money-printer"
MODELS_DIR="/home/ubuntu/models"
LOG_FILE="/home/ubuntu/setup.log"

echo "=== Money Printer AWS Setup ===" | tee "$LOG_FILE"
date | tee -a "$LOG_FILE"

# ── System update ────────────────────────────────────────────────────────────
echo "[1/10] System update..." | tee -a "$LOG_FILE"
apt-get update -y && apt-get upgrade -y

# ── NVIDIA driver (T4 GPU) ───────────────────────────────────────────────────
echo "[2/10] NVIDIA driver..." | tee -a "$LOG_FILE"
apt-get install -y nvidia-driver-525 nvidia-cuda-toolkit
echo "CUDA check (may need reboot first):"
nvidia-smi 2>/dev/null || echo "  (nvidia-smi not available yet — will work after reboot)"

# ── Python 3.11 + faster-whisper ─────────────────────────────────────────────
echo "[3/10] Python + faster-whisper..." | tee -a "$LOG_FILE"
apt-get install -y python3.11 python3.11-venv python3-pip
python3.11 -m venv /home/ubuntu/whisper-env
source /home/ubuntu/whisper-env/bin/activate
pip install --upgrade pip
pip install faster-whisper fastapi uvicorn python-multipart aiofiles requests

# ── Pre-download Whisper Large V3 model ─────────────────────────────────────
echo "[4/10] Downloading Whisper Large V3 (2.9 GB)..." | tee -a "$LOG_FILE"
python3 -c "
from faster_whisper import WhisperModel
print('Downloading Whisper Large V3 to cache...')
model = WhisperModel('large-v3', device='cuda', compute_type='float16')
print('Model loaded successfully.')
" 2>&1 | tee -a "$LOG_FILE"

# ── Node.js 20 + PM2 ─────────────────────────────────────────────────────────
echo "[5/10] Node.js 20 + PM2..." | tee -a "$LOG_FILE"
curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
apt-get install -y nodejs
npm install -g pm2
node --version && npm --version && pm2 --version

# ── Headless Chrome dependencies (for Puppeteer bots) ───────────────────────
echo "[6/10] Headless Chrome dependencies..." | tee -a "$LOG_FILE"
apt-get install -y \
  xvfb libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 \
  libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 \
  libxrandr2 libgbm1 libasound2 libpangocairo-1.0-0 libgtk-3-0 \
  fonts-liberation chromium-browser

# ── Clone Money Printer repo ─────────────────────────────────────────────────
echo "[7/10] Cloning repo..." | tee -a "$LOG_FILE"
if [ -d "$APP_DIR" ]; then
  cd "$APP_DIR" && git pull
else
  git clone "$REPO" "$APP_DIR"
fi
cd "$APP_DIR"
npm install --production
echo "Repo installed."

# ── Install AWS service dependencies ─────────────────────────────────────────
echo "[8/10] Installing service dependencies..." | tee -a "$LOG_FILE"
cd "$APP_DIR/aws"
npm install express ws multer axios form-data @supabase/supabase-js dotenv
echo "Service deps installed."

# ── PM2 startup ──────────────────────────────────────────────────────────────
echo "[9/10] PM2 startup..." | tee -a "$LOG_FILE"
env PATH=$PATH:/usr/bin pm2 startup systemd -u ubuntu --hp /home/ubuntu

# ── startup.sh (runs on every boot) ──────────────────────────────────────────
echo "[10/10] Boot startup script..." | tee -a "$LOG_FILE"
cp "$APP_DIR/aws/startup.sh" /home/ubuntu/startup.sh
chmod +x /home/ubuntu/startup.sh
# Schedule via cron @reboot
(crontab -l 2>/dev/null; echo "@reboot /home/ubuntu/startup.sh >> /home/ubuntu/startup.log 2>&1") | crontab -

echo ""
echo "=== Setup complete! ==="
echo "Next steps:"
echo "  1. sudo reboot  (applies NVIDIA driver)"
echo "  2. After reboot: cd $APP_DIR/aws && cp .env.example .env && nano .env"
echo "  3. pm2 start pm2.config.js && pm2 save"
echo "  4. Check: pm2 status"
