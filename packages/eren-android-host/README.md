# Eren Android Device Host

Local ADB & Accessibility Helper bridge for **Eren**. Runs on the workstation where your Android phone or emulator is attached over USB/ADB, and opens an **authenticated outbound WebSocket relay** (`wss://` / `ws://`) back to Eren.

ADB is never exposed publicly over inbound ports.

## Requirements

- Node.js 20+
- Android Platform Tools (`adb`) installed on `PATH`
- Physical Android device with **USB Debugging** enabled, or a running Android Emulator

## Setup & Pairing

1. Open **Eren Live Cockpit -> Android Device** and click **Generate Pairing Code**.
2. Pair your local workstation:
   ```bash
   npx tsx packages/eren-android-host/src/cli.ts pair --server https://your-eren-url --code <PAIRING_CODE>
   ```
3. Run diagnostics:
   ```bash
   npx tsx packages/eren-android-host/src/cli.ts doctor
   ```
4. Connect the outbound relay:
   ```bash
   npx tsx packages/eren-android-host/src/cli.ts connect
   ```
