import { createRequire as createNativeRequire } from 'node:module';
import { constants } from 'node:os';
import { getSystemErrorMessage } from 'node:util';

const requireNative = createNativeRequire(import.meta.url);
let attributes: ReturnType<typeof loadAttributes> | undefined;

function loadAttributes() {
  // Resolve libc's symbols from the process to support glibc, musl and Darwin.
  const koffi = requireNative('koffi') as typeof import('koffi');
  const libc = koffi.load(null);
  const darwin = process.platform === 'darwin';
  // Darwin adds an options parameter and a resource-fork offset for reads and writes.
  const options = darwin ? ', int' : '';
  const position = darwin ? ', uint32_t' : '';
  return {
    list: libc.func(`intptr_t flistxattr(int, void *, size_t${options})`),
    get: libc.func(`intptr_t fgetxattr(int, const void *, void *, size_t${position}${options})`),
    set: libc.func(`int fsetxattr(int, const void *, const void *, size_t${position}, int)`),
    remove: libc.func(`int fremovexattr(int, const void *${options})`),
    listOptions: darwin ? [0] : [],
    readOptions: darwin ? [0, 0] : [],
    writeOptions: darwin ? [0, 0] : [0],
    unsupported: darwin ? constants.errno.ENOTSUP : constants.errno.EOPNOTSUPP,
    errno: koffi.errno,
  };
}

/** Copy extended attributes by descriptor before replacing the source. */
export function preserveFileAttributes(source: number, target: number): void {
  const api = attributes ??= loadAttributes();

  function check(result: number, operation: string, ignoredErrno?: number): number {
    if (result >= 0) return result;
    const errno = api.errno();
    if (errno === ignoredErrno) return 0;
    throw new Error(`${operation}: ${getSystemErrorMessage(-errno)}`);
  }

  function read(operation: string, fetch: (buffer: Buffer | null, length: number) => number, ignoredErrno?: number): Buffer {
    const size = check(fetch(null, 0), operation, ignoredErrno);
    if (ignoredErrno !== undefined && size === 0) return Buffer.alloc(0);
    // A zero-length attribute is valid. Pass a buffer even then so the second call reads its value.
    const buffer = Buffer.allocUnsafe(Math.max(size, 1));
    const length = check(fetch(buffer, buffer.length), operation);
    if (length > buffer.length) throw new Error(`${operation}: extended attribute changed while reading`);
    return buffer.subarray(0, length);
  }

  function names(fd: number): Map<string, Buffer> {
    const list = read('Cannot list extended attributes', (buffer, length) => api.list(fd, buffer, length, ...api.listOptions), api.unsupported);
    const names = new Map<string, Buffer>();
    for (let start = 0; start < list.length;) {
      const end = list.indexOf(0, start) + 1;
      const name = list.subarray(start, end);
      names.set(name.toString('hex'), name);
      start = end;
    }
    return names;
  }

  function value(fd: number, name: Buffer): Buffer {
    return read('Cannot read extended attribute', (buffer, length) => api.get(fd, name, buffer, length, ...api.readOptions));
  }

  const original = names(source);
  const staged = names(target);
  // A replacement can inherit a default ACL or label from its directory.
  for (const [key, name] of staged) {
    if (!original.has(key)) check(api.remove(target, name, ...api.listOptions), 'Cannot remove inherited extended attribute');
  }
  for (const [key, name] of original) {
    const bytes = value(source, name);
    if (staged.has(key) && bytes.equals(value(target, name))) continue;
    check(api.set(target, name, bytes, bytes.length, ...api.writeOptions), 'Cannot preserve extended attribute');
  }
}
