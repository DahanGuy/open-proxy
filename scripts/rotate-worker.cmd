@echo off
REM WARP_ROTATE_CMD entry point for Windows. All logic lives in rotate-worker.ts;
REM open-proxy runs this with the env it sets (WIREPROXY_CONFIG, WARP_WORKER_ID,
REM WARP_PROXY_URL).
setlocal
bun "%~dp0rotate-worker.ts" %*
exit /b %ERRORLEVEL%
