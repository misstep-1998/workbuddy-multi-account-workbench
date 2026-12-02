@echo off
rem WorkBuddy Multi-Account Workbench - env-clean launcher
rem If launched from AI/terminal sessions, leaked ELECTRON_RUN_AS_NODE=1 and
rem NODE_OPTIONS force Electron into plain-node mode (silent exit on start).
rem Clear them, then start the app relative to this folder (ASCII-only content
rem to avoid codepage garbling of Chinese filenames).
set "ELECTRON_RUN_AS_NODE="
set "NODE_OPTIONS="
for %%f in ("%~dp0dist\win-unpacked\*.exe") do start "" "%%f"
