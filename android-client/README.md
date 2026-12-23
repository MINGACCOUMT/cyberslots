# CyberSlots Android preview

Build the unmodified mobile web client with npm ci at the repository root and in mobile, then npm run build --prefix mobile.
Use PowerShell 7 with JAVA_HOME pointing to JDK 17 and ANDROID_HOME to the SDK including platform 35 and build-tools 35.0.0. Run ./android-client/build.ps1 with an Android debug keystore at ~/.android/debug.keystore. The output under dist is for testing only.

The APK embeds the mobile client. Pair with a running CyberSlots desktop host via Settings > Remote connection. Use a secure WSS relay. Android WebView does not provide browser PWA push or installation features. No Forge connection is included.
