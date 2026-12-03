# Changelog

## Unreleased

- Reuse a TCP connection during Live Scan and publish changed traces without a fixed polling delay in Fast mode.
- Offer the instrument's antenna and cable compensation profiles when available at 75 Ω.
- Add firmware 4.5.6 to the validated list and declare SoundBase Desktop targets, repository, and maintainer in the manifest.

- Expanded the README into a user guide for installation, Live Scan, troubleshooting, security, and support.
- Added a maintainer guide covering the project layout, tests, and packaging.
- Move the plugin's branding assets to `images/`.
- Organize the source into instrument communication and SoundBase integration.
- Remove the standalone `identify` and `trace` commands and their diagnostic-only code.

## 0.1.6

- Automatically reconnect after a short network interruption during Live Scan. Verify the instrument serial number and recover the sweep band before publishing a fresh trace.
- Show a reconnecting notice while the last trace is stale. Stop retrying when Live Scan stops or the retry window expires.

## 0.1.5

- Keep the SoundBase band selected in Fast mode and restore it after a sustained change on the instrument while Live Scan is running.
- Show the segment count, effective width, and estimated sweep time in High resolution mode.

## 0.1.4

- Build the Desktop ZIP from the runtime dependency graph in a temporary directory.
- Ship the runtime entry point, compiled modules, manifest, logos, and runtime dependencies. Keep diagnostics, tests, and simulator fixtures in the source checkout.

## 0.1.3

- Log a warning when an instrument reports firmware outside the validation list. The list starts with 4.5.4, and other reported versions can still connect.

## 0.1.2

- Use English for the interface, errors, command-line help, and documentation.
- Add light and dark PROMAX logos for SoundBase device cards.

## 0.1.1

- Rename the plugin to **PROMAX ATLAS**.
- Identify instruments by their ATLAS family, with a model-name fallback for firmware that omits the family field. Apply the identity check in discovery and manual setup.

## 0.1.0

- Add Live Scan for the PROMAX ATLAS NG over TCP, with manual setup and discovery from a configured address list.
- Add Fast and High resolution sweep modes, band readback, and manual attenuation controls.
- Add instrument identification and spectrum diagnostics, read-only RF profile lookup, and a local Desktop ZIP.
