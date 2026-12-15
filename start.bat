@echo off
cd /d "%~dp0"
if not exist ".env" (
  copy ".env.example" ".env" >nul
  echo Creato file .env da .env.example. Inserisci COC_API_KEYS per i dati live!
)
echo Avvio CoC War Atlas su http://localhost:3000 ...
start "" /b cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:3000"
node src/atlas-main.mjs
pause
