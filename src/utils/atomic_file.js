import fs from 'fs/promises';
import path from 'path';

const writeFileAtomic = async (file, content, mode = 0o600) => {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.tmp`;
	await fs.writeFile(temporary, content, { encoding: 'utf8', mode });
	await fs.rename(temporary, file);
};

export {
	writeFileAtomic
};
