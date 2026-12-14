const path = require('path');
const fs = require('fs');

function parseOutDir(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--outDir' || arg === '--outdir') {
      if (args[i + 1]) return args[i + 1];
    } else if (arg.startsWith('--outDir=') || arg.startsWith('--outdir=')) {
      return arg.split('=').slice(1).join('=');
    }
  }
  return 'dist';
}

async function runBuild() {
  const args = process.argv.slice(2);
  const outDir = parseOutDir(args);
  const resolvedOutDir = path.resolve(process.cwd(), outDir);

  const { build: viteBuild } = await import('vite');
  await viteBuild({
    build: {
      outDir,
      emptyOutDir: true,
    },
  });

  const esbuild = require('esbuild');
  await esbuild.build({
    entryPoints: ['server.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    sourcemap: true,
    outfile: path.join(resolvedOutDir, 'server.cjs'),
  });

  const indexHtmlPath = path.join(resolvedOutDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath) || fs.statSync(indexHtmlPath).size === 0) {
    throw new Error(`Build completed but ${indexHtmlPath} is missing or empty.`);
  }
}

runBuild().catch((err) => {
  console.error('Build failed:', err);
  process.exit(1);
});
