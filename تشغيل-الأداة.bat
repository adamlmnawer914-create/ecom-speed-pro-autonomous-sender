@echo off
title ECOM SPEED PRO - AUTONOMOUS SENDER
pushd "%~dp0"
echo.
echo Starting ECOM SPEED PRO - AUTONOMOUS SENDER (0 DH Local)...
echo Dashboard: http://localhost:3456
echo Keep this window open while the background sender is running.
echo.
start "" "http://localhost:3456"
node server.js
popd
pause
