import * as setupStateUtils from './setup_state.js';
import * as autheliaUtils from './authelia.js';

const AUTHELIA_GRACE = 300000;
const STARTED_AT = Date.now();

const isStarting = async () => {
	if (!setupStateUtils.isCompleted()) {
		return false;
	}

	if ((Date.now() - STARTED_AT) >= AUTHELIA_GRACE) {
		return false;
	}

	return !(await autheliaUtils.isReady());
};

export {
	isStarting
};
