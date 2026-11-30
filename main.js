import { SoundBasePlugin, runPlugin } from '@soundbase/plugin-shell';
import { discoverAtlasDevices } from './dist/soundbase/discover.js';
import { AtlasSpectrumAdapter } from './dist/soundbase/soundbase-adapter.js';

class AtlasPlugin extends SoundBasePlugin {
  discoverDevices() {
    return discoverAtlasDevices(this.config.addresses);
  }

  createSpectrumAnalyzerAdapter(device) {
    return new AtlasSpectrumAdapter(
      device.config.host,
      device.config.port,
      (message) => this.log('warn', message),
    );
  }
}

export default runPlugin(AtlasPlugin, {
  manifestPath: new URL('./soundbase-plugin.json', import.meta.url),
});
