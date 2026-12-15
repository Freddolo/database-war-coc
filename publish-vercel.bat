@echo off
cd /d "%~dp0"
echo === 1. Esportazione completa (tutti i clan + shards) per GitHub/Vercel ===
node src/export-vercel.mjs
if errorlevel 1 (
  echo Errore durante l'esportazione!
  pause
  exit /b 1
)

if not exist ".git" goto :no_git

echo.
echo === 2. Invio aggiornamento su GitHub ===
git add vercel-dist vercel.json
git diff --cached --quiet
if errorlevel 1 goto :do_push

echo Nessuna modifica nuova da caricare su GitHub.
goto :done

:do_push
git commit -m "Aggiornamento dati CoC War Atlas"
git push
echo.
echo Fatto! Vercel aggiornera' il tuo link pubblico in ~20 secondi.
goto :done

:no_git
echo.
echo Cartella "vercel-dist" pronta! Collega prima la cartella al tuo nuovo repository GitHub.

:done
pause
