import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

function entry(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/**
 * The real path of `target`, or of its nearest existing parent plus the rest, so symlinks can't lead
 * out. A link to something that doesn't exist yet is followed too: writing to it would create the file there.
 */
export function realish(target: string, hops = 0): string {
  let dir = target;
  const rest: string[] = [];
  for (;;) {
    const stat = entry(dir);
    if (stat?.isSymbolicLink() && hops < 40) return join(realish(resolve(dirname(dir), readlinkSync(dir)), hops + 1), ...rest);
    if (stat || dirname(dir) === dir) break;
    rest.unshift(basename(dir));
    dir = dirname(dir);
  }
  return join(realpathSync(dir), ...rest);
}

const escapes = (rel: string) => rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);

/** True when `target` (absolute) is `root` or inside it, after following symlinks. */
export function inside(root: string, target: string): boolean {
  return !escapes(relative(root, target)) && !escapes(relative(realish(root), realish(target)));
}

/** Files that usually hold secrets. Keel's own file tools don't show them to a model. */
const SECRET_FILE = /^(\.env(\..+)?|\.netrc|\.pypirc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|key|p12|pfx|keystore))$/i;
const SECRET_FILE_EXAMPLE = /^\.env\.(example|sample|template|dist|defaults?|test)$/i;

export function looksSecret(file: string): boolean {
  const name = basename(file);
  return SECRET_FILE.test(name) && !SECRET_FILE_EXAMPLE.test(name);
}
