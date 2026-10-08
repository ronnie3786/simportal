#!/bin/bash
set -euo pipefail
source_dir="$(cd "$(dirname "$0")" && pwd)"
output_dir="${1:?Pass an output directory outside Git}"
fixture_dir="${2:?Pass the fixture certificate directory}"
app_dir="$output_dir/NetworkProbe.app"
mkdir -p "$app_dir"
sdk="$(xcrun --sdk iphonesimulator --show-sdk-path)"
xcrun clang -target arm64-apple-ios18.0-simulator -isysroot "$sdk" -fobjc-arc \
  -framework UIKit -framework WebKit -framework Security "$source_dir/Probe.m" -o "$app_dir/NetworkProbe"
cp "$fixture_dir/server.der" "$app_dir/server.der"
cat > "$app_dir/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>org.example.simportal.NetworkProbe</string>
<key>CFBundleExecutable</key><string>NetworkProbe</string>
<key>CFBundleName</key><string>Network Probe</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleSupportedPlatforms</key><array><string>iPhoneSimulator</string></array>
<key>MinimumOSVersion</key><string>18.0</string>
<key>LSRequiresIPhoneOS</key><true/>
<key>UILaunchScreen</key><dict/>
<key>UIDeviceFamily</key><array><integer>1</integer><integer>2</integer></array>
</dict></plist>
PLIST
codesign --force --sign - "$app_dir"
printf '%s\n' "$app_dir"
