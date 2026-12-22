import * as path from 'path';
import { build } from 'vite';

// Mediabunny's core ships its individual modules to npm, so circular imports in it show up in the builds of its users.
// Type-only imports are erased and therefore don't count.

const cycles: string[] = [];

await build({
	configFile: false,
	logLevel: 'error',
	build: {
		write: false,
		minify: false,
		rollupOptions: {
			input: 'src/index.ts',
			onwarn: (warning) => {
				if (warning.code === 'CIRCULAR_DEPENDENCY') {
					cycles.push(warning.ids!.map(id => path.relative('.', id)).join(' -> '));
				}
			},
		},
	},
});

if (cycles.length > 0) {
	console.error(`❌ Found ${cycles.length} circular imports:`);
	cycles.forEach(cycle => console.error(`  - ${cycle}`));

	process.exit(1);
}

console.log('✅ No circular imports found.');
