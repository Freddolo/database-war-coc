@echo off
cd /d "%~dp0"
echo Generazione sito statico per Netlify in corso...
node src/export-netlify.mjs
echo.
echo Ora puoi trascinare la cartella "netlify-dist" su https://app.netlify.com/drop
explorer "%~dp0netlify-dist"
pause
