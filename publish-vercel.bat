@echo off
cd /d "%~dp0"
echo === 1. Esportazione completa (tutti i clan + shards) per GitHub/Vercel ===
node src/export-vercel.mjs
if errorlevel 1 (
  echo Errore durante l'esportazione!
  pause
  exit /b 1
)

if exist ".git" (
  echo.
  echo === 2. Invio aggiornamento su GitHub (Vercel aggiornera' il sito in ~20s) ===
  git add vercel-dist vercel.json
  git diff --cached --quiet
  if errorlevel 1 (
    git commit -m "Aggiornamento dati CoC War Atlas"
    git push
    echo.
    echo Fatto! Vercel sta aggiornando il tuo link pubblico.
  ) else (
    echo Nessuna modifica nuova da caricare su GitHub.
  )
) else (
  echo.
  echo Cartella "vercel-dist" pronta! Collega prima la cartella al tuo nuovo repository GitHub.
)
pause
