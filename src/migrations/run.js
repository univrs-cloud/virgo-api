import { createLog } from '../utils/log.js';

const log = createLog('migrations');

(async () => {
	log.info(`Post install running...`);
	try {
		const { default: updateNotificationConfiguration } = await import('./000_update_notification_configuration_files.js');
		await updateNotificationConfiguration();
		const { default: addSampleColumns } = await import('./006_add_sample_columns.js');
		await addSampleColumns();
		const { default: removeWetty } = await import('./008_remove_wetty.js');
		await removeWetty();
		const { default: snapshotOnlyChildren } = await import('./009_snapshot_only_children.js');
		await snapshotOnlyChildren();

		log.info(`Post install completed successfully!`);
	} catch (error) {
		log.error(`Post install failed:`, error);
	}
})();
