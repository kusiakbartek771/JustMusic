#!/bin/sh
# Szybki test na emulatorze/telefonie: zbuduj, zainstaluj, uruchom.
set -e
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}" PATH="$PATH:$HOME/Android/Sdk/platform-tools"
cd "$(dirname "$0")"
node scripts/build-www.mjs
npx cap sync android >/dev/null
(cd android && ./gradlew assembleDebug -q --console=plain)
adb install -r android/app/build/outputs/apk/debug/app-debug.apk >/dev/null
adb shell am force-stop app.justmusic.mobile
adb shell am start -n app.justmusic.mobile/.MainActivity >/dev/null
