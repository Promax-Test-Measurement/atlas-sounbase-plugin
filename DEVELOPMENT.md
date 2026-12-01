# Development and testing

The [user guide](README.md) covers local installation and Live Scan. This document covers running, testing, and packaging the plugin from source.

## Project layout

| Path | Responsibility |
| --- | --- |
| [`soundbase-plugin.json`](soundbase-plugin.json), [`images/`](images/) | Plugin identity, SoundBase contract, settings fields, and device branding. |
| [`main.js`](main.js) | Loads the SoundBase SDK, wires discovery, and creates an adapter for each device. |
| [`src/atlas/protocol.ts`](src/atlas/protocol.ts), [`src/atlas/address.ts`](src/atlas/address.ts) | TCP command transport, address parsing, and reply validation. |
| [`src/atlas/identify.ts`](src/atlas/identify.ts) | Identifies the instrument and reads its firmware version. |
| [`src/atlas/spectrum.ts`](src/atlas/spectrum.ts), [`src/atlas/segmented.ts`](src/atlas/segmented.ts), [`src/atlas/attenuation.ts`](src/atlas/attenuation.ts) | Spectrum mode, tuning and readback, trace stitching, and attenuation. |
| [`src/soundbase/discover.ts`](src/soundbase/discover.ts) | Finds ATLAS instruments at the configured addresses and reports them to SoundBase. |
| [`src/soundbase/soundbase-adapter.ts`](src/soundbase/soundbase-adapter.ts) | Applies sweep settings, coordinates device operations, publishes traces, and logs firmware warnings. |
| [`test/`](test/), [`test/fixtures/`](test/fixtures/) | Automated tests, simulated traces, and mock TCP replies. |
| [`tsconfig.desktop.json`](tsconfig.desktop.json), [`scripts/package-desktop.py`](scripts/package-desktop.py) | Runtime-only build and assembly of the local Desktop ZIP. |

## Build and test

Use Node.js 20 or later and npm. The packaging command also requires Python 3.8 or later available as `python`.

```sh
npm ci
npm test
npm run smoke
```

- `npm test` compiles TypeScript and checks manifest and logo references, protocol replies, instrument identification, firmware warnings, spectrum acquisition, and segment stitching.
- `npm run smoke` compiles and starts the SoundBase SDK on loopback with a mocked ATLAS. It exercises discovery, configuration, attenuation, and recovery from a lost connection. The simulator fixtures are used by the tests.
- To run the local plugin service from source, run `npm run build` followed by `npm start`.

## Runtime behavior

- The driver reuses one TCP connection during Live Scan. It sends a JSON array followed by CRLF and accepts reply parameters under `param` or `params`. Fast mode requests the next trace as soon as the previous reply arrives and suppresses consecutive identical graphs on the same band.
- A band change is confirmed against the instrument's readback and a stable spectrum trace. The adapter attempts to restore the previous settings if a configuration change fails.
- Fast mode keeps the band explicitly selected in SoundBase. After 1.5 seconds of off-band traces, it checks the instrument's configured band and retunes if needed. Off-band traces are withheld during recovery.
- PROMAX divides the frequency span by the number of samples. The adapter reports the frequency of the last sample as `stopHz` to SoundBase. High resolution sweeps publish only after all segments cover the band.
- High resolution reports the segment count, widest segment in hertz, and estimated sweep time in the effective configuration. It also sends the estimate as an informational device status entry.
- The adapter serializes operations to each configured endpoint. It reserves an instrument for one Live Scan entry while that entry is sweeping.
- During a TCP failure the adapter keeps the sweep session open and reports that its last trace is stale. Recovery checks the serial number before sending control commands and resumes after a fresh trace in the saved band. An unreachable device eventually reports failure. A different serial number ends the sweep without writing to the replacement.

## Build the Desktop ZIP

```sh
npm run package:desktop
```

The command compiles the discovery and adapter entry points into a temporary directory, including their TypeScript imports. It creates `release/atlas-plugin-<version>.zip` with the compiled runtime, manifest, logos, and dependencies pinned by the lockfile. The packaged `package.json` has only the `start` script. The tests, simulator, and this documentation live in the source checkout.

Use the [local installation instructions](README.md#install-from-the-zip) to load the extracted ZIP in SoundBase Desktop. After a packaging change, check that the service starts from the extracted folder and can discover an ATLAS, configure Live Scan, and deliver a trace.

## Versioning and validation

- Update the version in `soundbase-plugin.json`, `package.json`, and `package-lock.json` together. Record changes in the [changelog](CHANGELOG.md).
- Keep the SoundBase contract versions and the installed SDK in sync. The current manifest declares core **1.5** and SpectrumAnalyzer **1.3**.
- The firmware warning uses `VALIDATED_FIRMWARE` in [the adapter](src/soundbase/soundbase-adapter.ts). The list contains **4.5.4** and **4.5.6**. Connection and trace acquisition have also been exercised on a physical ATLAS NG 6G running **4.5.1**.
- Firmware **4.5.1** returned the available RF compensation profiles. With 75 Ω active in Spectrum Analyzer mode, it rejected remote profile selection.
- The extracted **0.1.4** ZIP has been tested using the service on Windows against the physical ATLAS. End-to-end checks in SoundBase Desktop, including the plot, waterfall, and theme logos, remain pending.
