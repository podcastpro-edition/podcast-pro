@echo off
rem Gera o PODCAST_PRO_Instalador_v15.exe com os arquivos atuais do repositorio embutidos.
rem Uso: compilar.bat [pasta de saida]
setlocal
set FW=C:\Windows\Microsoft.NET\Framework64\v4.0.30319
set SAIDA=%~1
if "%SAIDA%"=="" set SAIDA=%~dp0
set LISTA=%SAIDA%\recursos.rsp
type nul > "%LISTA%"
for %%f in ("%~dp0..\img_*.png" "%~dp0..\server.py" "%~dp0..\painel_index.html" "%~dp0..\painel_main.js" "%~dp0..\base_modelos.prproj" "%~dp0..\face_detection_yunet_2023mar.onnx" "%~dp0..\versao.json" "%~dp0requirements.txt" "%~dp0PODCAST_PRO.ccx" "%~dp0instalador.html") do >> "%LISTA%" echo /resource:"%%~ff",%%~nxf
"%FW%\csc.exe" -nologo -target:winexe -platform:anycpu -codepage:65001 -win32icon:"%~dp0icone.ico" -optimize+ -out:"%SAIDA%\PODCAST_PRO_Instalador_v15.exe" -r:"%FW%\System.IO.Compression.dll" -r:"%FW%\System.IO.Compression.FileSystem.dll" "@%LISTA%" "%~dp0Instalador.cs"
set ERRO=%ERRORLEVEL%
del "%LISTA%"
exit /b %ERRO%
