@echo off
chcp 65001 >nul
echo ========================================
echo   视频合并工具 - 一键打包
echo ========================================
echo.

set "VER="
for /f "usebackq delims=" %%v in (`node -p "require('./package.json').version"`) do set "VER=%%v"
set "START_TIME=%TIME%"
echo 版本: %VER%  开始时间: %START_TIME%
echo.

call npm run dist
if %ERRORLEVEL% NEQ 0 (
    echo.
    echo [失败] 打包出错，请检查上方错误信息
    if not defined CI pause
    exit /b 1
)

set "PKG=dist\video-merger-%VER%-setup.exe"
if not exist "%PKG%" (
    echo.
    echo [失败] 未找到预期安装包: %PKG%
    if not defined CI pause
    exit /b 1
)

echo.
echo ========================================
echo   打包完成！
echo   安装包: %PKG%
echo   开始: %START_TIME%  结束: %TIME%
echo ========================================
echo.

explorer dist
if not defined CI pause
