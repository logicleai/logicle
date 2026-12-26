import { defineConfig } from 'tsup'
import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync('./package.json', 'utf-8'))

// Packages that must stay external at runtime:
//   - next          → provided by the standalone output's node_modules
//   - native        → require prebuilt binaries, can't be bundled
const explicitExternal = [
  'next',
  'better-sqlite3',
  'sharp',
]

// Automatically bundle every dependency that isn't explicitly external.
// This list stays in sync with package.json without manual maintenance.
const noExternal = Object.keys(pkg.dependencies ?? {}).filter(
  (dep) => !explicitExternal.includes(dep)
)

// With code splitting, esbuild exports only `default` from a CommonJS module that is
// imported dynamically. gaxios (Google authentication) reads a named export that way,
// and fails when an HTTPS proxy is configured.
const gaxiosProxyAgent = {
  name: 'gaxios-proxy-agent',
  setup(build) {
    build.onLoad({ filter: /gaxios[\\/]build[\\/].*gaxios\.js$/ }, ({ path }) => ({
      contents: readFileSync(path, 'utf-8').replace(
        "await import('https-proxy-agent')",
        "require('https-proxy-agent')"
      ),
      loader: 'js',
    }))
  },
}

export default defineConfig({
  entry: {
    server: 'apps/backend/server.ts',
    'worker-script': 'packages/file-analyzer/src/worker/script.ts',
    'search-script': 'apps/backend/lib/search/script.ts',
    'tokenizer-script': 'apps/backend/lib/chat/tokenizer-worker/script.ts',
    'pgp-s2k-script': 'apps/backend/ee/pgp-s2k-worker/script.ts',
  },
  outDir: 'dist-server',
  target: 'node24',
  format: ['esm'],
  platform: 'node',
  sourcemap: true,
  clean: true,
  dts: false,
  // Inject a createRequire shim into every output file (including chunks) so
  // that CJS modules bundled into ESM output can use require() for Node builtins.
  esbuildOptions(options) {
    const cjsShim = `import { createRequire as __createRequire } from 'module'; var require = __createRequire(import.meta.url);`
    options.banner = { js: options.banner?.js ? `${cjsShim}\n${options.banner.js}` : cjsShim }
  },
  external: [/^next(?:\/.*)?$/, ...explicitExternal.slice(1)],
  noExternal,
  esbuildPlugins: [gaxiosProxyAgent],
})
