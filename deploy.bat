@echo off
setlocal

set "PLUGIN_DIR=C:\Users\user\AppData\Roaming\obsidian\plugin-scripts\8f3d5b2f87d096b2\.obsidian\plugins\canvas-branch-chat"

REM Uncomment the line below to always build a fresh main.js before copying
call npm run build || (echo [ERROR] Build failed & pause & exit /b 1)

if not exist "%~dp0main.js" (
    echo [ERROR] main.js not found next to the bat file. Run first: npm run build
    pause
    exit /b 1
)

if not exist "%PLUGIN_DIR%" mkdir "%PLUGIN_DIR%"

copy /Y "%~dp0main.js" "%PLUGIN_DIR%\main.js" >nul
if errorlevel 1 (
    echo [ERROR] Failed to copy main.js to %PLUGIN_DIR%
    pause
    exit /b 1
)

echo [OK] main.js copied to:
echo      %PLUGIN_DIR%
echo.
echo Now press Ctrl+R in Obsidian to reload the plugin.
pause
