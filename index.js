/**
 * @format
 */

import { AppRegistry } from 'react-native';
import App from './App';
import { name as appName } from './app.json';
import { runHeadlessDreamTask } from './src/platform/headlessDreamTask';

AppRegistry.registerComponent(appName, () => App);

// Background extraction from a process that has no UI (docs
// background-extraction-scheduling.md §6). Registration is permanent and cheap
// — headlessDreamTask only requires its heavy dependencies after checking its
// kill switch, so a normal launch pays nothing. Native calls
// `taskProvider()(data)`; the provider must return the task *function*.
AppRegistry.registerHeadlessTask('MnemoDream', () => runHeadlessDreamTask);
