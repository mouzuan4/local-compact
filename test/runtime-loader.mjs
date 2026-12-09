// Test-only peer resolver. It reads installed DSH packages without installing
// this bundle or changing a profile, package manager state, or node_modules.
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
const hostRequire = createRequire('/opt/dsh/package.json');
export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('@deepseek-ai/')) {
    return {url: pathToFileURL(hostRequire.resolve(specifier)).href, shortCircuit: true};
  }
  return nextResolve(specifier, context);
}
