/**
 * Test-only electron-builder config: reuse the official Roost Desktop config but skip
 * beforeBuild (which compiles NSIS installer progress resources via vswhere).
 * All runtime inputs under targets/win-x64 are already prepared by dir-roost.
 */
import { createElectronBuilderConfig } from 'file:///C:/Users/q9079/WorkBuddy%20AI/workbody.work/Roost-Desktop/upstream/deepseek-harness/apps/desktop/scripts/electron-builder-config.mjs';

const config = createElectronBuilderConfig();
delete config.beforeBuild;
export default config;
