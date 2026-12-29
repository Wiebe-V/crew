// What a hunt for bugs and needless code reads ("idle work" in lib/plan.mjs): the repository cut into parts, each as much as
// one agent can read with care. Pure; which part comes next is the planner's to say (`partToHunt`).

/** The most text in one part, in bytes, unless a single file is longer: about 40,000 tokens, which leaves room to think. */
export const PART_BYTES = 150_000;
/** The most files in one part: many small ones take as long as a few large ones. */
export const PART_FILES = 100;

// Nothing in these can be read for a bug: made by a tool, or no text. A lock file of a package manager ends in `.lock`, or has
// "lock" before the extension of a data file; `run-lock.mjs` is code about a lock, and is read.
const NO_CODE = /(^|\/)(node_modules|vendor|dist)\/|[-.]lock\.(json|ya?ml|toml|hcl|txt)$|\.(lockb?|map|snap|min\.\w+|svg|png|jpe?g|gif|webp|avif|ico|icns|pdf|woff2?|ttf|otf|eot|mp[34]|webm|wav|ogg|zip|gz|tgz|br|wasm|exe|dll|so|dylib|bin|parquet|csv|glb)$/i;

/** The files of a commit worth reading, from GitHub's answer for its whole tree: `[{ path, size, sha }]`. */
export const filesIn = (tree) => (tree?.tree ?? []).filter((e) => e.type === 'blob' && e.size > 0 && !NO_CODE.test(e.path)).map(({ path, size, sha }) => ({ path, size, sha }));

const bytes = (files) => files.reduce((sum, f) => sum + f.size, 0);
const fits = (files) => bytes(files) <= PART_BYTES && files.length <= PART_FILES;

/**
 * The parts of a repository: `[{ name, paths, files }]`. `paths` are what is read, a folder with a slash at its end, and
 * `name` says the same in a few words. A folder that is too large is cut into what lies in it, and what lies side by side and
 * is small goes together. A part has no lasting name: it is the files that are remembered as looked at, so that a folder that
 * grows does not begin anew.
 */
export function partsOf(files, folder = '') {
  if (!files.length) return [];
  if (folder && fits(files)) return [{ name: folder, paths: [folder], files }];
  const inside = new Map();
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const [first, ...rest] = f.path.slice(folder.length).split('/');
    const path = `${folder}${first}${rest.length ? '/' : ''}`;
    inside.set(path, [...(inside.get(path) ?? []), f]);
  }
  const parts = [];
  let open = null;
  const close = () => {
    if (open) parts.push({ name: open.paths.length > 1 ? `${open.paths[0]} to ${open.paths.at(-1)}` : open.paths[0], ...open });
    open = null;
  };
  for (const [path, its] of inside) {
    if (!fits(its) && path.endsWith('/')) {
      close();
      parts.push(...partsOf(its, path));
      continue;
    }
    if (open && !fits([...open.files, ...its])) close();
    open = { paths: [...(open?.paths ?? []), path], files: [...(open?.files ?? []), ...its] };
  }
  close();
  return parts;
}

/** Whether a text is about a part: it names a file or a folder of it. */
export const isAbout = (text, paths) => paths.some((p) => String(text ?? '').includes(p));

/**
 * Where a finding is: a file and a line in it, as `lib/plan.mjs:12`. A file without an extension counts when it cannot be taken
 * for a host with a port (`localhost:3000`): it lies in a folder (`docker/Dockerfile:3`, `./gradlew:3`), begins with a dot, or
 * its name ends in "file". What follows `//` is an address, not a folder.
 */
const PLACES = [
  /[\w@()[\]./-]*[\w)\]]\.\w+:\d+/,
  /(?<![\w@.:/-])([\w@()[\].-]+\/)+\.?[a-z_][\w-]*:\d+/i,
  /(?<![\w@.:/-])(\.[a-z_][\w-]*|\w+file):\d+/i,
];
export const namesPlace = (text) => PLACES.some((p) => p.test(text ?? ''));

/** The lines of a text that say where a finding is, without what makes them a list. */
export const findingLines = (text) => String(text ?? '').split(/\r?\n/).filter(namesPlace).map((l) => l.replace(/^[ \t]*[-*][ \t]*(\[[ xX]\][ \t]*)?/, '').trim());
