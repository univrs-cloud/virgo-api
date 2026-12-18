import * as setupStateUtils from '../../utils/setup_state.js';

const completeSetup = async () => {
	if (setupStateUtils.isCompleted()) {
		return;
	}

	// Writing the file is what ends setup mode: the watcher reports the new state to every client
	// and each socket loses the privileges it only held while setup was pending.
	await setupStateUtils.complete();
};

export default {
	name: 'setup',
	commands: {
		'host:setup:complete': { handler: completeSetup }
	}
};
