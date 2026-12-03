@echo off
rem 启动 WorkBuddy 多账号工作台。
rem 本机 GPU 进程不稳定，程序检测到标记文件后会自动改用 CPU 软件渲染
rem （app.disableHardwareAcceleration），保证不崩溃、不闪退。
start "" "%~dp0dist\win-unpacked\WorkBuddy多账号工作台.exe"
