#!/usr/bin/env bash
set -euo pipefail

echo ">> Pulling latest changes..."
git pull --ff-only

echo ">> Installing production dependencies..."
npm ci --omit=dev

echo ">> Reloading PM2 process..."
if pm2 describe niki >/dev/null 2>&1; then
    pm2 reload ecosystem.config.js --update-env
else
    pm2 start ecosystem.config.js
fi

pm2 save
echo ">> Deploy complete!"
