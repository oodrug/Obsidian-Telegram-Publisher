import esbuild from 'esbuild';
import module from 'node:module';
const builtinModules = module.builtinModules;

const production = process.argv.includes('production');
await esbuild.build({
	entryPoints: ['main.ts'],
	bundle: true,
	external: ['obsidian', 'electron', ...builtinModules],
	format: 'cjs',
	target: 'es2018',
	logLevel: 'info',
	sourcemap: production ? false : 'inline',
	 treeShaking: true,
	outfile: 'main.js',
});
