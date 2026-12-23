@echo off
rem Pokrece proxy i tunel u pozadini (bez prozora), preko pokreni.ps1.
rem Precica do ovog fajla ide u Startup folder korisnika (Win+R, shell:startup).
rem Ovaj prozor se sam zatvara posle par sekundi; proxy i tunel nastavljaju da rade.
rem Zaustavljanje: status.ps1 -Zaustavi
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0pokreni.ps1"
