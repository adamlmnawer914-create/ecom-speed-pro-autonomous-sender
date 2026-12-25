@echo off
title Install WhatsApp Web QR Support (Baileys)
pushd "%~dp0"
echo.
echo Installing @whiskeysockets/baileys, pino, qrcode...
echo.
call npm install @whiskeysockets/baileys pino qrcode --no-audit --no-fund
if errorlevel 1 (
  echo.
  echo [ERROR] Installation failed. Check your internet connection and try again.
) else (
  echo.
  echo [OK] Installed successfully! Restart the tool now.
)
popd
pause
