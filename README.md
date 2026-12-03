# PROMAX ATLAS for SoundBase

Use a PROMAX ATLAS instrument as a live spectrum source in SoundBase Desktop. In Coord, its traces appear in Live Scan and feed the plot and waterfall.

## Requirements

- SoundBase Desktop with local plugin loading.
- A PROMAX ATLAS model that provides spectrum traces over TCP. The plugin checks the manufacturer and ATLAS family during discovery and manual setup.
- A network route from the computer to the instrument's **IP CTRL** interface. The default command port is TCP **2222**. Find the instrument's address under **Settings → Network** on the ATLAS.

The firmware validation list contains **4.5.4** and **4.5.6**. If the instrument reports a different version, the plugin continues connecting and records a warning in its log.

## Install from the ZIP

1. Get the PROMAX ATLAS ZIP from your plugin maintainer, or [build it from source](DEVELOPMENT.md#build-the-desktop-zip).
2. Extract it into a plugin folder of your choice. The layout should be `SoundBasePlugins/atlas-plugin/soundbase-plugin.json`. The ZIP includes the runtime dependencies.
3. Quit SoundBase Desktop. Start a fresh instance with `SB_PLUGIN_DIRS` set to the parent folder, `SoundBasePlugins` in these examples.

   On **Windows**, run this in PowerShell and substitute the path to your SoundBase Desktop executable.

   ```powershell
   $env:SB_PLUGIN_DIRS = 'C:\SoundBasePlugins'
   & 'C:\path\to\SoundBase Desktop.exe'
   ```

   On **macOS**, run this in Terminal if you extracted into `~/SoundBasePlugins`.

   ```sh
   SB_PLUGIN_DIRS="$HOME/SoundBasePlugins" open -a "SoundBase Desktop"
   ```

4. Open **Settings → Plugins** and confirm that **PROMAX ATLAS** is listed and enabled. [SoundBase guide to loading local plugins](https://github.com/soundbase-lab/soundbase-plugin-template/blob/main/docs/running-in-soundbase.md)

## Connect an ATLAS and start Live Scan

1. In the **PROMAX ATLAS** plugin settings, enter the instrument addresses in **Device IP addresses**. Separate several addresses with commas. For a custom TCP port, append it to the address as in `192.0.2.10, 192.0.2.11:3222`.
2. In a **Coord** project, open the plot and select the gear in the Live Scan group to open **Live Scan Data Settings**.
3. Select the detected ATLAS. For manual setup, add **PROMAX ATLAS**, enter its **IP address** and fill in **TCP port (optional)** if needed.
4. Set the frequency band and sweep mode, save, then press **Live**.

## Sweep modes and controls

| Sweep mode | How it works |
| --- | --- |
| **Fast** | Reads the full selected band over a persistent connection and publishes each change in the trace. |
| **High resolution** | Divides the band into narrower segments and publishes a trace after all segments have been acquired. Expect slower updates as the number of segments increases. |

**Target segment width** applies in High resolution mode and defaults to **40 MHz**. The plugin uses up to eight segments, so a wide band may require wider segments than the target. The device's status shows the segment count, the width actually used, and the estimated sweep time.

**Input attenuation** shows the manual steps reported by the connected ATLAS. The plugin verifies each change on the instrument. If the ATLAS reports that Auto is active, the control displays **Auto (instrument)**. Use the instrument to enable Auto when that option is available.

**Antenna/cable profile** lists the RF compensation files reported by an ATLAS with 75 Ω input impedance. If the control is missing, select Spectrum Analyzer mode on the instrument and reopen the device in SoundBase. Some firmware versions require applying the profile on the instrument.

## Instrument settings and limitations

- Live Scan switches the ATLAS to **Spectrum Analyzer** mode and selects **dBm** when needed. It applies the selected band and waits for the trace to match it.
- When a High resolution sweep stops, the plugin restores the full selected band if the ATLAS is reachable. The ATLAS stays in Spectrum Analyzer mode with dBm selected.
- In Fast mode, Live Scan restores the band selected in SoundBase if it detects a sustained change on the ATLAS. While Live Scan is stopped, you can adjust the band directly on the instrument.
- If the connection drops during Live Scan, the plugin shows **Reconnecting** and retries for about 30 seconds. Any trace on the plot is the last one received. Sweeping resumes once the same ATLAS answers and the plugin can acquire a fresh trace in the previous band. Stopping Live Scan cancels further retries.
- Set resolution bandwidth (RBW) and detector on the instrument. The plugin's attenuation control uses the steps available on that instrument.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| **PROMAX ATLAS** is missing from Settings | Quit Desktop. Check that `SB_PLUGIN_DIRS` points to the folder containing `atlas-plugin`, and that `soundbase-plugin.json` is directly inside `atlas-plugin`. Launch Desktop again from the same shell. |
| The ATLAS is missing from the device picker | Check its IP address and TCP port, the **IP CTRL** connection and firewall rules. The instrument must identify as a PROMAX ATLAS to appear. |
| Live Scan fails or stops updating | Check that the ATLAS is powered on and reachable. If reconnection times out, restart Live Scan after the device is reachable again. If the address now belongs to a different ATLAS, reselect the instrument first. |
| Updates are slow | Select **Fast**, or use wider segments in **High resolution**. Check the RBW setting on the ATLAS if acquisition is still slow. |
| The trace is flat or weaker than expected | Check the antenna or cable connection, input attenuation and the compensation settings on the ATLAS. |
| The log shows a firmware warning | The reported version is outside the validation list. Check whether Live Scan starts and include the firmware version if you report an issue. |

## Security

The plugin runs on your computer with your user's permissions. Use a ZIP from a maintainer you trust. The plugin uses TCP to reach the instrument addresses you configure. Keep the ATLAS command port on a trusted local network and restrict access to the computers that need it.

## Support

Report plugin issues to the maintainer who supplied the ZIP. Include the plugin version, SoundBase Desktop version, operating system, ATLAS model and firmware, sweep mode, and the relevant lines from **Settings → Plugins → PROMAX ATLAS → Logs**. For instrument settings and connections, see the [ATLAS NG user manual](https://www.promax.es/downloads/manuals/English/atlas.pdf).
