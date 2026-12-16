// Workers Builds can run the build separately or just invoke wrangler deploy.
// In either case serve files built from the current chart sources.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

function changed(path, since) {
  const info = statSync(path)
  if (info.isDirectory()) return readdirSync(path).some((file) => changed(join(path, file), since))
  return info.mtimeMs > since
}

const entry = 'dist/index.html'
const inputs = ['index.html', 'src', 'public', 'package-lock.json', 'scripts/history.mjs']
if (!existsSync(entry) || inputs.some((path) => changed(path, statSync(entry).mtimeMs))) {
  execFileSync('npm', ['run', 'build'], { stdio: 'inherit' })
}
